import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { checkRollback, checkSchema, preflight, sourceRelease } from "./preflight.mts";
import { bundleWorker, priorMarker } from "./runtime.mts";
import { ReleaseBlocked, verifiedMigrations } from "./production.mts";

await test("pinned migrations and the actual Worker bundle pass offline", preflight);

await test("schema drift fails even when a readiness projection could still compile", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const sql of await verifiedMigrations()) {
      db.exec(sql);
    }
    checkSchema(db);
    for (const change of [
      "ALTER TABLE passkey ADD COLUMN unexpected TEXT",
      "ALTER TABLE session RENAME COLUMN token TO stale",
      "DROP VIEW design_access",
      "DROP VIEW design_access; CREATE VIEW design_access AS SELECT 1 AS stale",
      "CREATE TABLE unexpected(id TEXT)",
    ]) {
      db.exec(`SAVEPOINT probe; ${change}`);
      assert.throws(() => {
        checkSchema(db);
      }, ReleaseBlocked);
      db.exec("ROLLBACK TO probe; RELEASE probe");
    }
  } finally {
    db.close();
  }
});

const schemaMutations = [
  ["index", "CREATE UNIQUE INDEX passkey_credential", "CREATE INDEX passkey_credential"],
  ["index", "WHERE design_id IS NULL;", "WHERE design_id IS NOT NULL;"],
  ["index", "CREATE INDEX session_user ON session(user_id);", ""],
  ["table", "CHECK (number > 0)", "CHECK (number >= 0)"],
  [
    "table",
    "REFERENCES invitation(id) ON DELETE CASCADE",
    "REFERENCES invitation(id) ON DELETE RESTRICT",
  ],
  ["view", "u.email_verified = 1", "u.email_verified = 0"],
  ["view", "'commenter'", "'owner'"],
  [
    "trigger",
    "CREATE TABLE session",
    "CREATE TRIGGER unexpected AFTER INSERT ON user BEGIN SELECT 1; END; CREATE TABLE session",
  ],
] as const;
const migrations = await verifiedMigrations();
const sql = migrations.join("\n");
await Promise.all(
  schemaMutations.map(async ([type, before, after]) => {
    await test(`pinned ${type} fingerprint rejects changes to ${before}`, () => {
      const db = new DatabaseSync(":memory:");
      try {
        const changed = sql.replace(before, after);
        assert.notEqual(changed, sql);
        db.exec(changed);
        assert.throws(
          () => {
            checkSchema(db);
          },
          { _tag: "ReleaseBlocked", reason: `Unexpected ${type} definitions.` },
        );
      } finally {
        db.close();
      }
    });
  }),
);

const contents = await bundleWorker();
const priorContents = await bundleWorker("synthetic-prior");
const candidate = sourceRelease(contents, "a".repeat(40));
const previous = sourceRelease(priorContents, "b".repeat(40));

await test("rollback requires distinct revisions and independently built matching modules", () => {
  assert.ok(priorContents.startsWith(priorMarker));
  assert.notEqual(priorContents.slice(priorMarker.length).trim(), contents.trim());
  checkRollback(contents, candidate, previous, priorContents);
  for (const invalid of [
    sourceRelease(priorContents, "a".repeat(40)),
    sourceRelease(priorContents, "staging"),
    sourceRelease(contents, "b".repeat(40)),
    sourceRelease(`${priorContents}\nvoid 0;`, "b".repeat(40)),
  ]) {
    assert.throws(() => {
      checkRollback(contents, candidate, invalid, priorContents);
    }, ReleaseBlocked);
  }
  for (const fake of [
    contents,
    `${priorMarker}\n${contents}`,
    priorContents.slice(priorMarker.length),
  ]) {
    assert.throws(() => {
      checkRollback(contents, candidate, sourceRelease(fake, "b".repeat(40)), fake);
    }, ReleaseBlocked);
  }
  assert.throws(() => {
    checkRollback(contents, previous, candidate, priorContents);
  }, ReleaseBlocked);
});

const mutations = [
  [
    "missing module",
    (release) => Reflect.deleteProperty(release.config.manifest.modules, "worker.mjs"),
  ],
  ["wrong module", (release) => Reflect.set(release.config.manifest, "mainModule", "other.mjs")],
  [
    "missing auth binding",
    (release) => Reflect.deleteProperty(release.config.env, "BETTER_AUTH_SECRET"),
  ],
  [
    "foreign origin",
    (release) => Reflect.set(release.config.env.APP_ORIGIN, "value", "https://other.example.test"),
  ],
  [
    "non-string revision",
    (release) => Reflect.set(release.config.env.HOUSE_REVISION, "value", ["c".repeat(40)]),
  ],
  ["rebound D1", (release) => Reflect.set(release.config.env.DB, "id", "other")],
  ["wrong R2 type", (release) => Reflect.set(release.config.env.FILES, "type", "d1")],
  ["missing assets", (release) => Reflect.deleteProperty(release.config.env, "ASSETS")],
  ["asset owns API root", (release) => release.config.assets?.runWorkerFirst.shift()],
  ["asset owns API descendants", (release) => release.config.assets?.runWorkerFirst.pop()],
  ["missing compatibility flag", (release) => release.config.compatibilityFlags.pop()],
  ["schema downgrade", (release) => Reflect.deleteProperty(release.migrations, 2)],
] satisfies [string, (release: typeof candidate) => unknown][];
await Promise.all(
  mutations.map(async ([label, change]) => {
    await test(`candidate and rollback reject ${label}`, () => {
      const invalid = structuredClone(previous);
      const invalidCandidate = structuredClone(candidate);
      change(invalid);
      change(invalidCandidate);
      assert.throws(() => {
        checkRollback(contents, candidate, invalid, priorContents);
      }, ReleaseBlocked);
      assert.throws(() => {
        checkRollback(contents, invalidCandidate, previous, priorContents);
      }, ReleaseBlocked);
    });
  }),
);

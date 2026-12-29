import assert from "node:assert/strict";
import { appendFile, copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { TestContext } from "node:test";

import { passkey as passkeyPlugin } from "@better-auth/passkey";
import { runMigrations } from "@alchemy.run/sql/Migrations";
import { makeD1MigrationExecutor } from "@alchemy.run/cloudflare/D1/ApplyMigrations";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import type { Column } from "drizzle-orm";
import { getTableColumns } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import type { FileSystem, Path } from "effect";

import { checkFiles, history as expected } from "../scripts/production.mts";
import { enrollmentTicket, passkey } from "../server/auth-schema";
import { readiness } from "../server/readiness";

type Migration = Effect.Effect<unknown, unknown, FileSystem.FileSystem | Path.Path>;

const directory = path.join(import.meta.dirname, "../migrations");
const auth = "0001_auth.sql";
const workspace = "0002_workspace.sql";
const passkeys = "0003_passkeys.sql";

const database = function database(t: TestContext) {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
  t.after(() => {
    db.close();
  });
  return db;
};

const fixture = async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "house-migrations-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  await copyFile(path.join(directory, auth), path.join(dir, auth));
  return dir;
};

const migrate = async function migrate(db: DatabaseSync, dir = directory, afterBatch?: () => void) {
  const executor = makeD1MigrationExecutor((sql: string) =>
    Effect.try(() => {
      const first = db.prepare(sql);
      if (first.sourceSQL.trim() === sql.trim()) {
        return { result: [{ results: first.all() }] };
      }
      db.exec(sql);
      afterBatch?.();
      return { result: [{ success: true }] };
    }),
  );
  const migration: Migration = runMigrations({
    input: { dir },
    stamped: {},
    withExecutor: (apply) => apply(executor),
  });
  return await Effect.runPromise(
    migration.pipe(Effect.provide(NodeFileSystem.layer), Effect.provide(NodePath.layer)),
  );
};

const ledger = function ledger(db: DatabaseSync) {
  return db
    .prepare("SELECT name, hash FROM __alchemy_migrations ORDER BY id")
    .all()
    .map((row) => [row.name, row.hash]);
};

const snapshot = function snapshot(db: DatabaseSync) {
  return {
    changes: db.prepare("SELECT total_changes() AS changes").get(),
    schema: db.prepare("PRAGMA schema_version").get(),
    history: db.prepare("SELECT * FROM __alchemy_migrations ORDER BY id").all(),
  };
};

await test("clean Alchemy D1 setup installs the pinned auth, workspace and passkey history", async (t) => {
  const db = database(t);
  await checkFiles(directory);
  await migrate(db);
  assert.deepEqual(ledger(db), expected);
  const names = db
    .prepare("SELECT name FROM sqlite_schema WHERE type IN ('table','view') ORDER BY name")
    .all();
  assert.deepEqual(
    names.map((row) => row.name),
    [
      "__alchemy_migrations",
      "account",
      "address",
      "design",
      "design_access",
      "enrollment_ticket",
      "invitation",
      "passkey",
      "rate_limit",
      "revision",
      "revision_notification",
      "session",
      "user",
      "verification",
      "workspace",
      "workspace_access",
    ],
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

await test("0001 through 0003 preserves sessions, credential logins, practice roles and design grants", async (t) => {
  const db = database(t);
  const dir = await fixture(t);
  await migrate(db, dir);
  assert.deepEqual(ledger(db), expected.slice(0, 1));
  db.exec(`
    INSERT INTO user(id,name,email,email_verified,created_at,updated_at)
      VALUES ('u','Owner','owner@example.test',1,1,1),('v','Guest','guest@example.test',1,1,1),
        ('m','Member','member@example.test',1,1,1);
    INSERT INTO account(id,user_id,account_id,provider_id,password,created_at,updated_at)
      VALUES ('p','u','u','credential','synthetic-password-hash',1,1);
    INSERT INTO session(id,user_id,token,expires_at,created_at,updated_at)
      VALUES ('s','u','fixture-session',4102444800000,1,1);
  `);
  const identity = () => ({
    users: db.prepare("SELECT * FROM user ORDER BY id").all(),
    sessions: db.prepare("SELECT * FROM session ORDER BY id").all(),
    logins: db.prepare("SELECT * FROM account ORDER BY id").all(),
  });
  const before = identity();
  assert.equal(before.sessions.length, 1);
  assert.equal(before.users.length, 3);
  assert.equal(before.logins.length, 1);
  await copyFile(path.join(directory, workspace), path.join(dir, workspace));
  await migrate(db, dir);
  assert.deepEqual(ledger(db), expected.slice(0, 2));
  assert.deepEqual(identity(), before);

  db.exec(`
    INSERT INTO workspace VALUES ('w','u','Practice');
    INSERT INTO address VALUES ('a','w','Property');
    INSERT INTO design VALUES ('d','w','a','Demo');
    INSERT INTO invitation VALUES ('i','w','d','guest@example.test','u','v'),
      ('j','w',NULL,'member@example.test','u','m'), ('k','w','d','pending@example.test','u',NULL);
    INSERT INTO revision VALUES ('r','d',1,1,'u');
    INSERT INTO revision_notification VALUES ('r','v');
  `);
  const grants = () => ({
    invitations: db.prepare("SELECT * FROM invitation ORDER BY id").all(),
    practices: db.prepare("SELECT * FROM workspace_access ORDER BY user_id").all(),
    designs: db.prepare("SELECT * FROM design_access ORDER BY user_id").all(),
    revisions: db.prepare("SELECT * FROM revision ORDER BY id").all(),
    notices: db.prepare("SELECT * FROM revision_notification").all(),
  });
  const practice = grants();
  const prior = snapshot(db);
  await migrate(db, dir);
  assert.deepEqual(snapshot(db), prior);
  await copyFile(path.join(directory, passkeys), path.join(dir, passkeys));
  await migrate(db, dir);
  assert.deepEqual(ledger(db), expected);
  assert.deepEqual(identity(), before);
  assert.deepEqual(grants(), practice);
  db.exec(`
    INSERT INTO passkey(id, public_key, user_id, credential_id, counter, device_type, backed_up)
      VALUES ('key','synthetic','u','credential',0,'singleDevice',0);
    INSERT INTO enrollment_ticket VALUES ('${"a".repeat(64)}','pending@example.test',4102444800000,'k',NULL);
  `);
  const populated = snapshot(db);
  await migrate(db, dir);
  assert.deepEqual(snapshot(db), populated);
  assert.deepEqual(identity(), before);
  const roles = db
    .prepare("SELECT user_id,role FROM design_access WHERE design_id='d' ORDER BY user_id")
    .all();
  assert.deepEqual(
    roles.map((row) => [row.user_id, row.role]),
    [
      ["m", "member"],
      ["u", "owner"],
      ["v", "commenter"],
    ],
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

await test("Alchemy refuses edited, missing and out-of-order history without changing the database", async (t) => {
  const db = database(t);
  const dir = await fixture(t);
  await migrate(db);
  const before = snapshot(db);
  await assert.rejects(migrate(db, dir), {
    _tag: "RewrittenMigrationHistoryError",
    removed: [workspace, passkeys],
  });
  await copyFile(path.join(directory, workspace), path.join(dir, workspace));
  await copyFile(path.join(directory, passkeys), path.join(dir, passkeys));
  await appendFile(path.join(dir, passkeys), "\n-- synthetic edit\n");
  await assert.rejects(checkFiles(dir), {
    _tag: "ReleaseBlocked",
    reason: "Migration checksum mismatch.",
  });
  await assert.rejects(migrate(db, dir), {
    _tag: "RewrittenMigrationHistoryError",
    changed: [passkeys],
  });
  await copyFile(path.join(directory, passkeys), path.join(dir, passkeys));
  await appendFile(path.join(dir, workspace), "\n-- synthetic edit\n");
  await assert.rejects(migrate(db, dir), {
    _tag: "RewrittenMigrationHistoryError",
    changed: [workspace],
  });
  await copyFile(path.join(directory, workspace), path.join(dir, workspace));
  await writeFile(path.join(dir, "0000_early.sql"), "CREATE TABLE early(id TEXT);");
  await assert.rejects(checkFiles(dir), {
    _tag: "ReleaseBlocked",
    reason: "Unreviewed migration entries.",
  });
  await assert.rejects(migrate(db, dir), {
    _tag: "NonLinearMigrationHistoryError",
    pending: ["0000_early.sql"],
  });
  assert.deepEqual(snapshot(db), before);
});

await test("a failing forward migration is not marked applied and can be corrected before its first success", async (t) => {
  const db = database(t);
  const dir = await fixture(t);
  await copyFile(path.join(directory, workspace), path.join(dir, workspace));
  await copyFile(path.join(directory, passkeys), path.join(dir, passkeys));
  await migrate(db, dir);
  const before = snapshot(db);
  const pending = "0004_fixture.sql";
  await writeFile(path.join(dir, pending), "INSERT INTO missing_table VALUES ('failure');");
  await assert.rejects(migrate(db, dir), { _tag: "MigrationError" });
  assert.deepEqual(snapshot(db), before);
  await writeFile(path.join(dir, pending), "CREATE TABLE recovered(id TEXT);");
  await migrate(db, dir);
  assert.deepEqual(
    ledger(db).map(([name]) => name),
    [auth, workspace, passkeys, pending],
  );
  assert.deepEqual(db.prepare("SELECT * FROM recovered").all(), []);
});

await test("a lost response after commit is reconciled from the ledger without replaying DDL", async (t) => {
  const db = database(t);
  const dir = await fixture(t);
  await migrate(db, dir);
  await copyFile(path.join(directory, workspace), path.join(dir, workspace));
  await copyFile(path.join(directory, passkeys), path.join(dir, passkeys));
  let repliesLost = 0;
  await migrate(db, dir, () => {
    repliesLost += 1;
    throw new Error("Synthetic response loss after applying a migration");
  });
  assert.equal(repliesLost, 2);
  assert.deepEqual(ledger(db), expected);
  assert.deepEqual(db.prepare("SELECT * FROM design_access").all(), []);
});

await test("an intact ledger cannot mask an unavailable authentication or practice table", async (t) => {
  const db = database(t);
  await migrate(db);
  const { sql } = new SQLiteSyncDialect().sqlToQuery(readiness);
  assert.deepEqual(db.prepare(sql).all(), []);
  for (const table of [
    "session",
    "account",
    "rate_limit",
    "verification",
    "revision_notification",
    "passkey",
    "enrollment_ticket",
  ]) {
    db.exec(`SAVEPOINT probe; ALTER TABLE ${table} RENAME TO missing_table;`);
    assert.throws(() => db.prepare(sql), /no such table/u);
    db.exec("ROLLBACK TO probe; RELEASE probe;");
  }
  for (const [table, column] of [
    ["user", "image"],
    ["passkey", "credential_id"],
    ["enrollment_ticket", "digest"],
  ]) {
    db.exec(`SAVEPOINT probe; ALTER TABLE ${table} RENAME COLUMN ${column} TO old_column;`);
    assert.throws(() => db.prepare(sql), /no such column/u);
    db.exec("ROLLBACK TO probe; RELEASE probe;");
  }
  assert.deepEqual(ledger(db), expected);
});

await test("passkey schema matches the installed Better Auth plugin and D1 columns", async (t) => {
  const db = database(t);
  await migrate(db);
  const fields = Object.entries(passkeyPlugin().schema.passkey.fields);
  const columns = Object.entries(getTableColumns(passkey));
  assert.deepEqual(
    Object.fromEntries(columns.map(([key, col]) => [key, [col.dataType, col.notNull]])),
    {
      id: ["string", true],
      ...Object.fromEntries(fields.map(([key, field]) => [key, [field.type, field.required]])),
    },
  );
  for (const [name, table] of [
    ["passkey", passkey],
    ["enrollment_ticket", enrollmentTicket],
  ] as const) {
    const actual = db.prepare(`PRAGMA table_info(${name})`).all();
    assert.deepEqual(
      actual.map((col) => [col.name, col.type, col.notnull]),
      Object.values<Column>(getTableColumns(table)).map((col) => [
        col.name,
        col.getSQLType().toUpperCase(),
        Number(col.notNull),
      ]),
    );
  }
  assert.equal(db.prepare("PRAGMA index_info(passkey_user)").get()?.name, "user_id");
});

await test("passkeys are unique across accounts and a ticket binds to exactly one live target", async (t) => {
  const db = database(t);
  await migrate(db);
  db.exec(`
    INSERT INTO user(id,name,email,email_verified,created_at,updated_at)
      VALUES ('u','Owner','owner@example.test',1,1,1), ('r','Recover','recover@example.test',1,1,1);
    INSERT INTO workspace VALUES ('w','u','Practice');
    INSERT INTO invitation VALUES ('i','w',NULL,'new@example.test','u',NULL);
  `);
  const addKey =
    db.prepare(`INSERT INTO passkey(id, public_key, user_id, credential_id, counter, device_type, backed_up)
    VALUES (?, 'fixture', ?, ?, 0, 'singleDevice', 0)`);
  addKey.run("p", "r", "credential");
  addKey.run("p2", "r", "another");
  assert.throws(
    () => addKey.run("p3", "u", "credential"),
    /UNIQUE constraint failed: passkey.credential_id/u,
  );
  assert.throws(() => addKey.run("p4", "missing", "new"), /FOREIGN KEY/u);

  const ticket = db.prepare("INSERT INTO enrollment_ticket VALUES (?, ?, 4102444800000, ?, ?)");
  const email = "new@example.test";
  const digest = "a".repeat(64);
  const other = "b".repeat(64);
  assert.throws(() => ticket.run("invalid", email, "i", null), /valid_ticket_digest/u);
  assert.throws(() => ticket.run("z".repeat(64), email, "i", null), /valid_ticket_digest/u);
  assert.throws(() => ticket.run(digest, email, null, null), /one_ticket_target/u);
  assert.throws(() => ticket.run(digest, email, "i", "r"), /one_ticket_target/u);
  assert.throws(() => ticket.run(digest, email, "missing", null), /FOREIGN KEY/u);
  assert.throws(() => ticket.run(digest, email, null, "missing"), /FOREIGN KEY/u);
  ticket.run(digest, email, "i", null);
  const recovery = "recover@example.test";
  assert.throws(
    () => ticket.run(digest, recovery, null, "r"),
    /UNIQUE constraint failed: enrollment_ticket.digest/u,
  );
  assert.throws(
    () => ticket.run(other, email, "i", null),
    /UNIQUE constraint failed: enrollment_ticket.invitation_id/u,
  );
  ticket.run(other, recovery, null, "r");
  assert.throws(
    () => ticket.run("c".repeat(64), recovery, null, "r"),
    /UNIQUE constraint failed: enrollment_ticket.user_id/u,
  );
  db.exec("DELETE FROM invitation WHERE id = 'i'");
  const remaining = db.prepare("SELECT digest FROM enrollment_ticket");
  assert.deepEqual(
    remaining.all().map((row) => row.digest),
    [other],
  );
  db.exec("DELETE FROM user WHERE id = 'r'");
  assert.deepEqual(remaining.all(), []);
  assert.deepEqual(db.prepare("SELECT * FROM passkey").all(), []);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

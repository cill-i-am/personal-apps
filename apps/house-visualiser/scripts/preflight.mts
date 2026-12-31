import { createHash } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { Column } from "drizzle-orm";
import { getTableColumns, getTableName, getViewSelectedFields } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";

import * as auth from "../server/auth-schema";
import { readiness } from "../server/readiness";
import type { WorkerBindings } from "../server/worker";
import * as practice from "../server/workspace-schema";
import { history, requireCheck, verifiedMigrations } from "./production.mts";
import { bundleWorker, priorMarker, workerConfig } from "./runtime.mts";

const schemaFingerprints = {
  table: "36b0e7f151910b25693eff329e7af6dd11795fa1db4914b550784dfda5dab58c",
  index: "b0add671a0d7162f068c88144edb93eca01e580e962c829041a5ee69be8967d7",
  view: "be50d01b547bd342a2075f58571d119302c427336021f3cd33c1ce1b57c73477",
  trigger: "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
};

export const checkSchema = function checkSchema(db: DatabaseSync) {
  const { designAccess, workspaceAccess, ...workspace } = practice;
  const tables = [...Object.values(auth), ...Object.values(workspace)];
  const objects = db
    .prepare("SELECT type, name FROM sqlite_schema WHERE type IN ('table','view')")
    .all();
  const expected = [
    ...tables.map((table) => `table/${getTableName(table)}`),
    "view/design_access",
    "view/workspace_access",
  ];
  requireCheck(
    isDeepStrictEqual(
      objects.map((row) => `${String(row.type)}/${String(row.name)}`).toSorted(),
      expected.toSorted(),
    ),
    "Unexpected schema objects.",
  );
  const columns = db.prepare("SELECT name,type,`notnull` FROM pragma_table_xinfo(?) ORDER BY cid");
  for (const table of tables) {
    const name = getTableName(table);
    const actual = columns.all(name).map((row) => [row.name, row.type, row.notnull]);
    const declared = Object.values<Column>(getTableColumns(table)).map((col) => [
      col.name,
      col.getSQLType().toUpperCase(),
      Number(col.notNull),
    ]);
    requireCheck(isDeepStrictEqual(actual, declared), `Column mismatch in ${name}.`);
  }
  for (const [name, view] of [
    ["design_access", designAccess],
    ["workspace_access", workspaceAccess],
  ] as const) {
    const actual = columns.all(name).map((row) => row.name);
    const declared = Object.values<Column>(getViewSelectedFields(view)).map((col) => col.name);
    requireCheck(isDeepStrictEqual(actual, declared), `View mismatch in ${name}.`);
  }
  const definitions = db.prepare(
    "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type=? ORDER BY name",
  );
  for (const [type, expectedHash] of Object.entries(schemaFingerprints)) {
    const hash = createHash("sha256")
      .update(JSON.stringify(definitions.all(type)))
      .digest("hex");
    requireCheck(hash === expectedHash, `Unexpected ${type} definitions.`);
  }
  db.prepare(new SQLiteSyncDialect().sqlToQuery(readiness).sql).all();
  requireCheck(db.prepare("PRAGMA foreign_key_check").all().length === 0, "Broken foreign keys.");
};

/** Exercise staging without opening a socket or reading an asset directory. */
export const sourceRelease = (contents: string, revision: string) => ({
  config: workerConfig(contents, 0, "staging", null, "synthetic-assets", revision),
  migrations: structuredClone(history),
});

type Release = ReturnType<typeof sourceRelease>;

const checkRelease = function checkRelease({ config, migrations }: Release, contents: string) {
  const revision = config.env.HOUSE_REVISION.value;
  requireCheck(
    typeof revision === "string" && /^[0-9a-f]{40}$/u.test(revision),
    "Invalid revision.",
  );
  requireCheck(isDeepStrictEqual(migrations, history), "Incompatible migration history.");
  requireCheck(
    contents.trim().length > 0 &&
      isDeepStrictEqual(config.manifest, {
        mainModule: "worker.mjs",
        modules: { "worker.mjs": { type: "esm", contents } },
      }),
    "Invalid Worker module.",
  );
  const bindings = {
    APP_ORIGIN: { type: "text", value: "https://house.example.test" },
    HOUSE_STAGE: { type: "text", value: "staging" },
    HOUSE_REVISION: { type: "text", value: revision },
    BETTER_AUTH_SECRET: { type: "text", value: null },
    DB: { type: "d1", id: "DB" },
    FILES: { type: "r2", name: "FILES" },
    ASSETS: { type: "assets" },
  } satisfies Record<keyof WorkerBindings, unknown>;
  requireCheck(
    isDeepStrictEqual(config.env, bindings),
    "Unexpected Worker bindings or auth origin.",
  );
  requireCheck(
    isDeepStrictEqual(config.assets, {
      directory: path.resolve("synthetic-assets"),
      hasUserWorker: true,
      runWorkerFirst: ["/api", "/api/*"],
    }),
    "Worker must own API routes.",
  );
  const { manifest, env, assets, ...runtime } = config;
  requireCheck(
    isDeepStrictEqual(runtime, {
      name: "house",
      compatibilityDate: "2026-12-17",
      compatibilityFlags: ["nodejs_compat"],
    }),
    "Worker runtime drift.",
  );
};

/** The marked prior build uses current source and cannot attest to a historical release. */
export const checkRollback = function checkRollback(
  contents: string,
  candidate: Release,
  previous: Release,
  priorContents: string,
) {
  const priorBody = priorContents.slice(priorMarker.length).trim();
  requireCheck(
    priorBody.length > 0 &&
      !contents.startsWith(priorMarker) &&
      priorContents.startsWith(`${priorMarker}\n`) &&
      priorBody !== contents.trim(),
    "Expected a distinct synthetic prior build.",
  );
  checkRelease(candidate, contents);
  checkRelease(previous, priorContents);
  requireCheck(
    candidate.config.env.HOUSE_REVISION.value !== previous.config.env.HOUSE_REVISION.value,
    "Rollback requires a distinct revision.",
  );
};

export const preflight = async function preflight() {
  const migrations = await verifiedMigrations();
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
  try {
    for (const sql of migrations) {
      db.exec(sql);
    }
    checkSchema(db);
  } finally {
    db.close();
  }
  const [contents, priorContents] = await Promise.all([
    bundleWorker(),
    bundleWorker("synthetic-prior"),
  ]);
  checkRollback(
    contents,
    sourceRelease(contents, "a".repeat(40)),
    sourceRelease(priorContents, "b".repeat(40)),
    priorContents,
  );
};

if (import.meta.main) {
  await preflight();
  process.stdout.write(
    "Offline source checks passed. Rollback used a synthetic prior build. Deployment and historical artifacts remain unverified.\n",
  );
}

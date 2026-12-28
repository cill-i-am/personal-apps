import assert from "node:assert/strict";

import { getTableConfig } from "drizzle-orm/sqlite-core";
import * as Schema from "effect/Schema";
import type { Miniflare } from "miniflare";

import { buildWorker, start } from "./local.ts";
import { recordsTable } from "./schema.ts";
import { archive } from "./worker.ts";
import type { record } from "./worker.ts";

const call = async (
  server: Miniflare,
  path: string,
  method?: string,
  body?: unknown,
  status = 200,
) => {
  const response = await server.dispatchFetch(`http://localhost/${path}`, {
    method: method ?? "GET",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal(response.status, status);
  return await response.text();
};
const project = "sample-library";
const make = (id: string, kind: typeof record.Type.kind, text: string) => ({
  project,
  id,
  kind,
  text,
  sources: [`https://example.invalid/${id}`],
});
const records = [
  make("layout", "decision", "Keep reference cards beside the shelf"),
  make("permit", "prediction", "Catalogue review seems likely but remains unconfirmed"),
  make("report", "open-question", "When will the sample catalogue review arrive?"),
] as const;
const parseArchive = Schema.decodeUnknownSync(Schema.fromJsonString(archive));
const envelope = (rows: readonly unknown[]) => ({
  scope: "personal",
  version: 1,
  records: rows,
});
const script = await buildWorker();
const workers = new AsyncDisposableStack();
const openWorker = async () =>
  workers.adopt(await start(false, script), async (server) => {
    await server.dispose();
  });
try {
  const a = await openWorker();
  const b = await openWorker();
  const lookup = async (slug = project) =>
    parseArchive(await call(a, `lookup?project=${slug}`)).records;
  const legacyDb = await a.getD1Database("DB");
  const config = getTableConfig(recordsTable);
  const keyColumns = config.primaryKeys.flatMap((key) => key.columns.map((column) => column.name));
  const expectedColumns = config.columns.map((column) => ({
    name: column.name,
    type: column.getSQLType().toUpperCase(),
    notnull: Number(column.notNull),
    pk: keyColumns.indexOf(column.name) + 1,
  }));
  const { results } = await legacyDb.prepare("PRAGMA table_info(records)").all();
  assert.equal(results.length, expectedColumns.length);
  for (const [index, column] of expectedColumns.entries()) {
    assert.partialDeepStrictEqual(results[index], column);
  }
  const [legacy] = records;
  const insert = legacyDb.prepare("INSERT INTO records VALUES(?,?,?)");
  await insert.bind(legacy.project, legacy.id, JSON.stringify(legacy)).run();
  await Promise.all(
    records
      .slice(1)
      .toReversed()
      .map(async (row) => await call(a, "records", "POST", row, 201)),
  );
  assert.deepEqual(await lookup(), records);
  await call(a, "records", "POST", legacy, 409);
  const backup = await call(a, "export");
  assert.equal(backup, JSON.stringify(envelope(records)));
  const decoded = parseArchive(backup);
  await call(b, "restore", "POST", decoded);
  assert.equal(await call(b, "export"), backup);
  await call(b, "restore", "POST", { ...decoded, scope: "work" }, 400);
  const novel = make("new", "decision", "A synthetic additional decision");
  const restoreUnchanged = async (rows: readonly unknown[], status: number) => {
    await call(b, "restore", "POST", envelope(rows), status);
    assert.equal(await call(b, "export"), backup);
  };
  await restoreUnchanged([novel, legacy], 409);
  await restoreUnchanged([novel, novel], 409);
  await restoreUnchanged([novel, { ...legacy, sources: [] }], 400);
  await restoreUnchanged([], 200);
  const bulk = Array.from({ length: 67 }, (_, index) => ({
    ...novel,
    id: `row-${String(index).padStart(2, "0")}`,
    text: `Mixed "quotes" é 🪴 / ${index}`,
  }));
  await restoreUnchanged([...bulk, legacy], 409);
  await restoreUnchanged([novel, ...bulk, novel], 409);
  await call(b, "restore", "POST", envelope(bulk));
  assert.deepEqual(parseArchive(await call(b, "export")).records, [...records, ...bulk]);
  const edited = { ...records[0], text: "Move reference cards beside the desk" };
  await call(a, "records", "PUT", edited, 204);
  const updated = await lookup();
  assert.deepEqual(updated[0], edited);
  await call(a, "records", "DELETE", { project, id: "permit" }, 204);
  await call(a, "records", "DELETE", { project, id: "permit" }, 404);
  await call(a, "records", "PUT", records[1], 404);
  assert.deepEqual(await lookup(), [edited, records[2]]);
  assert.deepEqual(await lookup("other"), []);
  await call(a, "records", "POST", { ...legacy, project: "other" }, 201);
  assert.deepEqual(await lookup(), [edited, records[2]]);
  assert.deepEqual(await lookup("other"), [{ ...legacy, project: "other" }]);
  const last = { ...novel, project: "other", id: "zzz" };
  await call(a, "records", "POST", last, 201);
  const beforeCorruption = await call(a, "export");
  assert.equal(
    beforeCorruption,
    JSON.stringify(envelope([{ ...legacy, project: "other" }, last, edited, records[2]])),
  );
  const key = { project: "broken", id: "bad" };
  const row = { ...legacy, ...key };
  const rejectCorrupt = async (body: string) => {
    await insert.bind(key.project, key.id, body).run();
    await call(a, "export", "GET", undefined, 500);
    await call(a, "lookup?project=broken", "GET", undefined, 500);
    assert.deepEqual(await lookup(), [edited, records[2]]);
    await call(a, "records", "DELETE", key, 204);
    assert.equal(await call(a, "export"), beforeCorruption);
  };
  await rejectCorrupt("{");
  await rejectCorrupt(JSON.stringify({ ...row, sources: [] }));
  await rejectCorrupt(JSON.stringify({ ...row, project }));
  await rejectCorrupt(JSON.stringify({ ...row, id: "different" }));
  await rejectCorrupt(JSON.stringify({ ...row, scope: "work" }));
  await rejectCorrupt(JSON.stringify(edited));
  const invalid = { ...novel, sources: ["https://example.invalid:bad/path"] };
  await call(a, "records", "POST", invalid, 400);
  await call(a, "restore", "POST", envelope([invalid]), 400);
  assert.equal(await call(a, "export"), beforeCorruption);
  const remote = await a.dispatchFetch("https://example.invalid/export");
  assert.equal(remote.status, 403);
  const browser = await a.dispatchFetch("http://localhost/export", {
    headers: { Origin: "https://example.invalid" },
  });
  assert.equal(browser.status, 403);
  const db = await b.getD1Database("DB");
  await db.exec("ALTER TABLE records RENAME TO unavailable");
  await call(b, "records", "POST", novel, 500);
  await call(b, "restore", "POST", envelope([novel]), 500);
} finally {
  await workers.disposeAsync();
}

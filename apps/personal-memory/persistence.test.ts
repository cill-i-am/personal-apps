import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { Miniflare } from "miniflare";

import { buildWorker } from "./local.ts";

const record = {
  project: "synthetic-library",
  id: "sample",
  kind: "decision",
  text: "Use a separate catalogue for reference cards",
  sources: ["https://example.invalid/reference-card"],
};

await test("persisted local D1 reopens with exact archive bytes and project boundaries", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "personal-memory-synthetic-"));
  const script = await buildWorker();
  const open = () =>
    new Miniflare({
      compatibilityFlags: ["url_standard"],
      host: "127.0.0.1",
      port: 0,
      modules: true,
      script,
      d1Databases: ["DB"],
      d1Persist: directory,
    });
  try {
    await using first = new AsyncDisposableStack();
    const a = first.adopt(open(), async (server) => {
      await server.dispose();
    });
    const db = await a.getD1Database("DB");
    await db.exec(await readFile("migrations/0001.sql", "utf-8"));
    await db
      .prepare("INSERT INTO records VALUES (?,?,?)")
      .bind(record.project, record.id, JSON.stringify(record))
      .run();
    const response = await a.dispatchFetch("http://localhost/export");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const expected = JSON.stringify({ scope: "personal", version: 1, records: [record] });
    assert.equal(await response.text(), expected);
    await first.disposeAsync();
    await using second = new AsyncDisposableStack();
    const b = second.adopt(open(), async (server) => {
      await server.dispose();
    });
    const reopened = await b.dispatchFetch("http://localhost/export");
    assert.equal(reopened.status, 200);
    assert.equal(await reopened.text(), expected);
    const other = await b.dispatchFetch("http://localhost/lookup?project=unrelated");
    assert.equal(other.status, 200);
    assert.equal(
      await other.text(),
      JSON.stringify({ scope: "personal", version: 1, records: [] }),
    );
    const rejected = await b.dispatchFetch("http://localhost/records", {
      method: "POST",
      body: JSON.stringify(record),
      headers: { Origin: "https://example.invalid" },
    });
    assert.equal(rejected.status, 403);
    const unchanged = await b.dispatchFetch("http://localhost/export");
    assert.equal(await unchanged.text(), expected);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

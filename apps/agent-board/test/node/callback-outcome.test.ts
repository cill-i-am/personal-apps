import type { Capture } from "@personal-apps/outcomes/http";
import { strict as assert } from "node:assert";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { reportCallback, reportExpiry } from "../../src/callback-outcome.ts";

await test("a stale callback writes no diagnostic, a late sink failure settles after the delivery", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE deliveries(id TEXT PRIMARY KEY,status TEXT);INSERT INTO deliveries VALUES ('one','pending')",
    );
    const commit = db.prepare(
      "UPDATE deliveries SET status='delivered' WHERE id='one' AND status='pending'",
    );
    const changed = Number(commit.run().changes);
    const stale = Number(commit.run().changes);
    const began = Promise.withResolvers<boolean>();
    const gate = Promise.withResolvers<boolean>();
    const seen: string[] = [];
    const id = crypto.randomUUID();
    const sink = async (entry: { operation: string }) => {
      seen.push(entry.operation);
      began.resolve(true);
      await gate.promise;
    };
    assert.equal(changed, 1);
    assert.equal(stale, 0);
    assert.equal(
      await reportCallback(
        (entry) => {
          seen.push(entry.operation);
        },
        stale,
        id,
        1,
        "Delivered",
        Date.now(),
        "accepted",
      ),
      false,
    );
    assert.equal(seen.length, 0);
    const reporting = reportCallback(sink, changed, id, 1, "Delivered", Date.now(), "accepted");
    assert.equal(await Promise.race([began.promise, reporting]), true);
    assert.equal(await Promise.race([reporting, Promise.resolve("waiting")]), "waiting");
    gate.reject(new Error("sink unavailable"));
    assert.equal(await reporting, false);
    assert.equal(seen.length, 1);
    assert.notEqual(seen[0], id);
    assert.equal(db.prepare("SELECT status FROM deliveries").get()?.status, "delivered");
  } finally {
    db.close();
  }
});

await test("expiry reports only committed rows without recipient data even on sink rejection", async () => {
  const seen: Parameters<Capture>[0][] = [];
  const sink: Capture = async (entry) => {
    seen.push(entry);
    await Promise.reject(new Error("offline"));
  };
  await reportExpiry(sink, "elapsed", 0, Date.now());
  await reportExpiry(sink, "elapsed", 2, Date.now());
  assert.equal(seen.length, 1);
  const [record] = seen;
  assert.ok(record?.hop === "expiry");
  assert.deepEqual(Object.keys(record).toSorted(), [
    "affected",
    "app",
    "durationMs",
    "hop",
    "operation",
    "outcome",
    "reason",
    "version",
  ]);
  assert.equal(record.affected, 2);
  assert.equal(record.reason, "elapsed");
  assert.equal(record.outcome, "Expired");
});

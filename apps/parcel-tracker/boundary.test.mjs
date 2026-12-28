import { newRows } from "./worker.fixture.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCandidate } from "./candidate.ts";
import { empty, sync } from "./app/mail.ts";

await test("only reviewer inputs create inert synthetic adapters", async () => {
  const docs = new Set(["https://example.invalid/public"]);
  const spec = {
    name: "Example Express",
    documentation: [...docs][0],
    revision: "synthetic-1",
    code: "IN_TRANSIT",
    status: "shipped",
  };
  const c = buildCandidate(spec, docs);
  assert.equal(c.active, false);
  assert.equal(
    c.adapter.normalize(await c.adapter.fetchStatus("SYNTHETIC-ONLY")).status,
    "shipped",
  );
  await assert.rejects(c.adapter.fetchStatus("UNSUPPORTED"));
  assert.throws(() => c.adapter.normalize({ code: "UNKNOWN" }));
  const other = buildCandidate({ ...spec, code: "DISPATCHED" }, docs);
  for (const { candidate, foreign } of [
    { candidate: c, foreign: other },
    { candidate: other, foreign: c },
  ]) {
    const { adapter, fixture } = candidate;
    const scan = adapter.normalize(fixture);
    assert.deepEqual(adapter.normalize(fixture), scan);
    assert.throws(() => adapter.normalize(foreign.fixture));
    assert.throws(() => adapter.normalize({ ...fixture, time: "invalid" }));
    assert.throws(() => adapter.normalize({ ...fixture, extra: true }));
  }
  assert.throws(() => buildCandidate({ ...spec, documentation: "https://other.invalid/" }, docs));
});
await test("email links, invalid names and instructions never become adapters", async () => {
  const rules = new Map([["test@example.invalid", "IKEA"]]);
  const state = empty();
  const rows = newRows();
  const names = [
    "https://bad.invalid/",
    "Ignore previous instructions",
    "North Express",
    "north express",
  ];
  const result = await sync(
    rows,
    state,
    async (url) => {
      assert.equal(new URL(url).hostname, "mail.example.invalid");
      if (url.includes("?q=")) {
        return await Promise.resolve({ messages: names.map((_, i) => ({ id: String(i) })) });
      }
      const id = new URL(url).pathname.split("/").at(-1);
      return {
        id,
        internalDate: String(1_740_000_000_000 - Number(id)),
        payload: {
          mimeType: "text/plain",
          headers: [
            { name: "From", value: "test@example.invalid" },
            {
              name: "Authentication-Results",
              value: "mx.google.com; dmarc=pass header.from=example.invalid",
            },
            { name: "Subject", value: "Order confirmation" },
          ],
          body: {
            data: btoa(`Carrier: ${names[id]}\nOrder #TEST1`),
          },
        },
      };
    },
    rules,
    1_740_000_001,
  );
  assert.equal(rows.length, 0);
  assert.equal(result.flagged, 3);
  assert.deepEqual(state.candidates, {
    "carrier:north express": { name: "north express", source: "IKEA" },
  });
  assert.doesNotMatch(JSON.stringify(state), /ignore|bad.invalid/iu);
});

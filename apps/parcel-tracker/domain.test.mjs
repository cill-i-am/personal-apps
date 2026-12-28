import { inSequence } from "./test-sequence.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { registry } from "./app/adapters.ts";
import { add, record, refresh, update } from "./app/domain.ts";
import { setup, unchanged } from "./executor.fixture.ts";

const event = { status: "ordered", at: "2026-03-01T10:00:00Z", detail: "Demo" };
const order = { merchant: "Demo", orderId: "X", event };
const personal = { ...order, dataset: "personal" };
const refund = { ...event, status: "refund_landed", amount: 12 };
const returned = () => {
  const p = add([], {
    ...personal,
    direction: "outbound_return",
    currency: "EUR",
  });
  record(p, refund);
  return p;
};
await test("4 replay ignores persisted key order and omitted optionals", async () => {
  const p = add([], order);
  const [initial] = p.events;
  assert.ok(initial);
  const { id, source, status, at, detail } = initial;
  p.events = [{ id, source, status, at, detail }];
  const { run, read } = setup(p);

  const replay = run.bind(undefined, "record_event");
  await replay({ dataset: "synthetic", id: p.id, event: { ...event, detail: " Demo " } });
  const readResult = await read();
  assert.deepEqual(readResult.events, p.events);
  const correction = { ...event, corrects: id };
  await replay({ dataset: "synthetic", id: p.id, event: correction });
  await replay({ dataset: "synthetic", id: p.id, event: correction });
  const readResult2 = await read();
  assert.equal(readResult2.events.length, 2);
  const r = returned();
  r.events[1] = { amount: refund.amount, ...r.events[1] };
  assert.equal(record(r, refund), false);
  assert.throws(() => record(r, { ...refund, amount: 13 }), /refund/u);
});

await test("5 unrelated patches preserve explicit generic tracking and URL", async () => {
  const trackingId = "DPD-DEMO-1";
  const manualUrl = "https://tracking.example.invalid/demo";
  const p = add([], { ...order, trackingId, carrier: "generic", manualUrl });
  const { run, read } = setup(p);
  await run("update_parcel", {
    dataset: "synthetic",
    id: p.id,
    description: "New",
  });
  const saved = await read();
  assert.equal(saved.carrier, "generic");
  assert.equal(saved.manualUrl, manualUrl);
  assert.equal(update([p], p, { trackingId }).carrier, "dpd_ie");
  assert.equal(add([], { ...personal, trackingId }).carrier, "generic");
});

await test("7 landed refunds accept only the same normalized currency", async () => {
  const p = returned();
  const { run, dispatch, read } = setup(p);
  const patch = { dataset: p.dataset, id: p.id };
  await inSequence(["EUR", "eur", "Eur"], async (currency) => {
    const updateParcelResult = await run("update_parcel", { ...patch, currency });
    assert.equal(updateParcelResult.currency, "EUR");
  });
  const before = await read();
  await inSequence(["USD", "EU", ""], async (currency) => {
    const updateParcelResult = await dispatch("update_parcel", { ...patch, currency }, true);
    assert.equal(updateParcelResult.ok, false);
  });
  assert.deepEqual(await read(), before);
});

await test("8 rejected patches preserve caller-owned state", () => {
  const all = [add([], { ...order, trackingId: "A" })];
  const [p] = all;
  add(all, { ...order, trackingId: "B" });
  unchanged(all, () => update(all, p, { trackingId: "B" }), /Identity/u);
  unchanged(all, () => update(all, p, { merchant: "Other", deadline: "bad" }), /date/u);
});

await test("10 personal order enrichment retains a named carrier", async () => {
  const p = add([], { ...personal, carrier: "dpd_ie" });
  const { run, read } = setup(p);
  const input = { ...personal, trackingId: "X1234" };
  unchanged([p], () => add([p], { ...input, carrier: "generic" }), /conflict/u);
  await run("add_parcel", input);

  const replay = await run("add_parcel", input);
  assert.equal(replay.id, p.id);
  const saved = await read();
  assert.equal(saved.trackingId, input.trackingId);
  assert.equal(saved.carrier, p.carrier);
  const all = [p];
  add(all, { ...input, orderId: "Y", carrier: p.carrier });
  unchanged(all, () => add(all, input), /identity/iu);
});

await test("11 duplicate enrichment commits only with a valid event", () => {
  const all = [add([], order)];
  const [p] = all;
  const input = { ...order, trackingId: "DPD-DEMO-1" };
  unchanged(
    all,
    () => add(all, { ...input, event: { ...event, status: "bogus" } }),
    /Invalid event/u,
  );
  assert.equal(add(all, { ...input, event: { ...event, status: "shipped" } }), p);
  assert.equal(p.carrier, "dpd_ie");
  assert.equal(p.trackingId, input.trackingId);
  assert.equal(p.events.length, 2);
});

await test("12 transient URL failure reports a failed refresh without committing delivery", async (t) => {
  let fail = true;
  registry.set("transient", {
    detect: () => false,
    fetchStatus: async () => await Promise.resolve({ ...event, status: "delivered" }),
    normalize: (scan) => scan,
    url() {
      if (fail) {
        fail = false;
        throw new Error("URL failed");
      }
      return "https://tracking.example.invalid/demo";
    },
  });
  t.after(() => registry.delete("transient"));
  const p = add([], { ...order, carrier: "transient", trackingId: "T" });
  const { dispatch, read } = setup(p);
  const result = await dispatch("refresh_parcel", { id: p.id }, true);
  const saved = await read();
  assert.deepEqual(saved.events, structuredClone(p.events));
  assert.equal(saved.closedAt, null);
  assert.equal(result.ok, true);
  assert.equal(result.value.ok, false);
  fail = true;
  const before = structuredClone(p);
  const refreshResult = await refresh(p);
  assert.equal(refreshResult.ok, false);
  assert.deepEqual(p, before);
  const refreshResult2 = await refresh(p);
  assert.equal(refreshResult2.changed, true);
  assert.ok(p.closedAt ?? "");
});

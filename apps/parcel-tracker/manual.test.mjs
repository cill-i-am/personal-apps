import { inSequence } from "./test-sequence.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { session } from "./host.ts";

const dataset = "personal";
const event = {
  status: "ordered",
  detail: "ordered",
  source: "email_manual",
  at: "2026-03-01T12:00:00Z",
};
const order = { dataset, merchant: "Flatpack Demo", orderId: "TEST-1", event };
const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const setup = () => {
  const dispatch = session();
  const run = async (tool, input = {}) => {
    assert.ok(typeof tool === "string");
    const r = await dispatch(tool, input, true);
    assert.ok(r.ok, JSON.stringify(r));
    return r.value;
  };
  return { dispatch, run };
};
await test("four personal imports are isolated from matching fixtures and replay safely", async () => {
  const { dispatch, run } = setup();
  const rows = [
    order,
    {
      ...order,
      carrier: "dpd_ie",
      trackingId: "DPD-DEMO-1",
      orderId: "TEST-2",
      event: { ...event, status: "shipped" },
    },
    {
      ...order,
      merchant: "Amazon Demo",
      orderId: "MAIL-DEMO-1",
      carrier: "amazon",
      expectedDate: day(1),
    },
    {
      ...order,
      orderId: "TEST-ORIGINAL",
      direction: "outbound_return",
      deadline: day(7),
      expectedRefund: 23.5,
      currency: "EUR",
      event: { ...event, status: "return_pending" },
    },
  ];
  const denied = await dispatch("add_parcel", order);
  assert.equal(denied.error._tag, "HostToolApprovalRequired");
  const parcels = await inSequence(rows, async (input) => {
    const addParcelResult = await run("add_parcel", input);
    assert.ok(addParcelResult.parcel);
    return addParcelResult.parcel;
  });
  await inSequence(rows.entries(), async ([i, input]) => {
    const addParcelResult = await run("add_parcel", input);
    assert.deepEqual(addParcelResult.parcel, parcels[i]);
  });
  assert.deepEqual(
    parcels.map((p) => p.status),
    ["ordered", "shipped", "ordered", "return_pending"],
  );
  assert.equal(parcels.length, 4);
  const ret = parcels.at(-1);
  assert.ok(ret);
  assert.equal(ret.originalOrderId, "TEST-ORIGINAL");
  assert.equal(ret.deliveredAt, null);
  assert.equal(ret.refund.landedAt, null);
  assert.equal(ret.refund.status, "expected");
  assert.equal(ret.closedAt, null);
  const before = await run("list_parcels");
  assert.equal(before.parcels.length, 4);
  await run("scan_gmail");
  await run("scan_gmail");
  await run("refresh_all_open");
  const refreshParcelResult = await dispatch("refresh_parcel", { id: parcels[1].id }, true);
  assert.equal(refreshParcelResult.ok, false);
  assert.deepEqual(await run("list_parcels"), before);
  const searchParcelsResult = await run("search_parcels", { query: "MAIL-DEMO-1" });
  assert.equal(searchParcelsResult.parcels.length, 1);
  const listParcelsResult = await run("list_parcels", { dataset: "synthetic" });
  assert.equal(listParcelsResult.parcels.length, 1);
});
await test("real UTC date, normalized provenance, explicit scope and cross-dataset write guards", async () => {
  const { dispatch, run } = setup();
  const { parcel: p } = await run("add_parcel", {
    ...order,
    expectedDate: day(-1),
  });
  assert.ok(p);
  const { id } = p;
  assert.equal(p.status, "delayed");
  const a = await run("update_parcel", { dataset, id, expectedDate: day(0) });
  assert.equal(a.parcel.status, "ordered");
  const input = {
    dataset,
    id,
    event: {
      ...event,
      at: "2026-03-02T10:00:00Z",
      status: "shipped",
      detail: "discard-me",
    },
  };
  const b = await run("record_event", input);
  assert.deepEqual(await run("record_event", input), b);
  assert.equal(b.parcel.events[1].source, "email_manual");
  assert.equal(b.parcel.events[1].detail, "shipped");
  await inSequence(
    [
      ["add_parcel", { ...order, dataset: undefined }],
      ["add_parcel", { ...order, description: "reject" }],
      ["add_parcel", { ...order, expectedDate: day(4) }],
      ["add_parcel", { ...order, orderId: undefined }],
      ["record_event", { ...input, dataset: "synthetic" }],
      ["close_parcel", { dataset: "synthetic", id, reason: "test" }],
      ["update_parcel", { dataset: "synthetic", id, merchant: "test" }],
    ],
    async ([tool, args]) => {
      const dispatchResult = await dispatch(
        tool,
        Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined)),
        true,
      );
      assert.equal(dispatchResult.ok, false);
    },
  );
  assert.deepEqual(await run("get_parcel", { id }), b);
  const closeParcelResult = await run("close_parcel", { dataset, id, reason: "Completed" });
  assert.ok(closeParcelResult.parcel.closedAt ?? "");
});
await test("unmarked legacy probe stays synthetic even on an identical personal import", async () => {
  const { run } = setup();
  const { parcel } = await run("add_parcel", {
    ...order,
    dataset: "synthetic",
    event: { ...event, source: "manual" },
  });
  const {
    dataset: unused,
    originalOrderId,
    refund,
    status,
    overdue,
    trackingUrl,
    deliveredAt,
    ...legacy
  } = parcel;
  const dispatch = session([legacy]);
  const listParcelsResult = await dispatch("list_parcels");
  assert.equal(listParcelsResult.value.parcels.length, 0);
  const created = await dispatch("add_parcel", order, true);
  assert.notEqual(created.value.parcel.id, legacy.id);
  const getParcelResult = await dispatch("get_parcel", { id: legacy.id });
  assert.deepEqual(getParcelResult.value.parcel, parcel);
});

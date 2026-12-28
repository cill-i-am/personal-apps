import { inSequence } from "./test-sequence.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { session } from "./host.ts";
import { mailSession, assertFailure } from "./executor.fixture.ts";
import { z } from "zod";
import { add as seed } from "./app/domain.ts";
import { detect, registry } from "./app/adapters.ts";

const pretty = (p) => JSON.stringify(p, null, 2);
const event = {
  status: "ordered",
  at: "2026-03-01T10:00:00Z",
  detail: "Demo purchase",
};
const base = { merchant: "Flatpack Demo", orderId: "DEMO-1", event };
const shipped = { ...event, status: "shipped", at: "2026-03-02T10:00:00Z" };
const setup = () => {
  const raw = session();
  const dispatch = async (name = "", input = {}, approved = false) =>
    await raw(
      name,
      [
        "list_parcels",
        "search_parcels",
        "add_parcel",
        "update_parcel",
        "close_parcel",
        "record_event",
      ].includes(name)
        ? { dataset: "synthetic", ...input }
        : input,
      approved,
    );
  const loadParcel = async (id = "") => {
    const result = await dispatch("get_parcel", { id }, true);
    assert.equal(result.ok, true, JSON.stringify(result));
    const { parcel, summary } = result.value;
    assert.ok(parcel);
    assert.equal(
      summary,
      `${parcel.merchant} • ${parcel.status}${(parcel.closedAt ?? "") ? " (closed)" : ""}`,
    );
    assert.doesNotMatch(summary, /[\r\n]/u);
    return parcel;
  };
  const run = async (tool, input = {}) => {
    assert.ok(typeof tool === "string");
    const result = await dispatch(tool, input, true);
    assert.equal(result.ok, true, JSON.stringify(result));
    const { summary, parcel, parcels, results, addedEvents } = result.value;
    assert.equal(typeof summary, "string");
    assert.match(summary, /^[^\r\n]+$/u);
    assert.ok(summary.trim());
    if (parcel) {
      const suffix = (parcel.closedAt ?? "") ? " (closed)" : "";
      assert.equal(summary, `${parcel.merchant} • ${parcel.status}${suffix}`);
    }
    if (parcels) {
      assert.equal(summary, `${parcels.length} matching parcels`);
    }
    if (tool === "scan_gmail") {
      assert.equal(summary, `${addedEvents} synthetic events added`);
    }
    if (results) {
      const successes = results.filter((r) => r.ok).length;
      assert.equal(summary, `${successes} of ${results.length} refreshed`);
    }
    const scans = tool === "refresh_parcel" ? [result.value] : results;
    await inSequence(scans ?? [], async (r) => {
      const p = await loadParcel(r.id);
      assert.equal(r.status, p.status);
      assert.equal(typeof r.ok, "boolean");
      if (r.ok) {
        assert.equal(r.summary, r.changed === true ? "Scan added" : "No change");
      } else if (p.closedAt ?? "") {
        assert.equal(r.summary, "Already closed");
      } else if (p.trackingId ?? "") {
        assert.equal(r.summary, "No valid synthetic carrier scan");
      } else {
        assert.equal(r.summary, "No tracking ID");
      }
    });
    return result.value;
  };
  const add = async (input = {}) => {
    const result = await run("add_parcel", input);
    assert.ok(result.parcel);
    return result.parcel;
  };
  return { dispatch, run, add };
};
await test("inspect twelve tools and require exact approval for all eight writes", async () => {
  const { dispatch } = setup();
  const dispatchResult = await dispatch();
  assert.equal(dispatchResult.ok, true);
  const { tools } = dispatchResult.value;
  assert.ok(tools);
  assert.equal(tools.length, 12);
  const writes = {
    sync_parcel_mail: {},
    add_parcel: base,
    record_event: { id: "a", event },
    update_parcel: { id: "a" },
    refresh_parcel: { id: "a" },
    refresh_all_open: {},
    scan_gmail: {},
    close_parcel: { id: "a", reason: "demo" },
  };
  assert.deepEqual(
    tools.map((t) => t.name).toSorted(),
    [
      ...Object.keys(writes),
      "get_parcel",
      "list_parcels",
      "parcel_mail_status",
      "search_parcels",
    ].toSorted(),
  );
  await inSequence(Object.entries(writes), async ([name, input]) => {
    const denied = await dispatch(name, input);
    assert.equal(denied.error._tag, "HostToolApprovalRequired");
  });
  const dispatchResult2 = await dispatch(
    "scan_gmail",
    { sinceDays: 2 },
    { tool: "scan_gmail", input: { sinceDays: 1 } },
  );
  assert.equal(dispatchResult2.error._tag, "HostInputInvalid");
  const listParcelsResult = await dispatch("list_parcels");
  assert.deepEqual(listParcelsResult.value.parcels, []);
  const scanGmailResult = await dispatch("scan_gmail", { sinceDays: "x" }, true);
  assert.equal(scanGmailResult.error._tag, "HostInputInvalid");
  assert.ok(!/password|credential|apiKey/iu.test(JSON.stringify(tools)));
});
await test("mismatched approvals reject valid writes before side effects", async () => {
  const a = seed([], { ...base, trackingId: "DPD-DEMO-1" });
  const b = seed([], { ...base, orderId: "DEMO-2" });
  let started = false;
  const call = mailSession([a, b], () => {
    started = true;
  });
  const dataset = "synthetic";
  const list = async () => {
    const result = await call("list_parcels", { dataset, status: "all" });
    assert.ok(result.ok);
    return result.value.parcels;
  };
  const before = await list();
  const { id } = a;
  await inSequence(
    [
      ["add_parcel", { ...base, dataset, orderId: "NEW" }, { orderId: "OTHER" }],
      ["record_event", { dataset, id, event: shipped }, { id: b.id }],
      ["update_parcel", { dataset, id, description: "New" }, { description: "Old" }],
      ["close_parcel", { dataset, id, reason: "Done" }, { reason: "Other" }],
      ["refresh_parcel", { id }, { id: b.id }],
      ["refresh_all_open", {}, {}, "sync_parcel_mail"],
      ["sync_parcel_mail", {}, {}, "refresh_all_open"],
    ],
    async ([tool, input, patch, approvedTool = tool]) => {
      const approval = {
        tool: approvedTool,
        input: { ...input, ...patch },
      };
      const callResult = await call(tool, input, approval);
      assert.equal(callResult.error._tag, "HostInputInvalid", tool);
      assert.equal(started, false);
      assert.deepEqual(await list(), before);
    },
  );
});
await test("four open parcels, mixed refresh, refund and explicit close", async () => {
  const { run, add } = setup();
  const a = await add(base);
  assert.equal(a.trackingId, null);
  const b = await add({
    ...base,
    orderId: "DEMO-2",
    event: shipped,
    trackingId: "dpd-demo-1",
  });
  const c = await add({
    merchant: "Amazon Demo",
    carrier: "amazon",
    expectedDate: "2099-01-03",
    event,
  });
  const d = await add({
    ...base,
    direction: "outbound_return",
    originalId: a.id,
    deadline: "2099-02-01",
    postagePaid: 3,
    expectedRefund: 24.5,
    currency: "EUR",
    event: { ...event, detail: "Awaiting confirmation" },
  });
  const listParcelsResult = await run("list_parcels");
  assert.deepEqual(listParcelsResult.parcels.map((p) => p.status).toSorted(), [
    "ordered",
    "ordered",
    "ordered",
    "shipped",
  ]);
  assert.equal(c.expectedDate, "2099-01-03");
  assert.equal(d.refund.status, "expected");
  const returns = async (merchant) => {
    assert.ok(typeof merchant === "string");
    const result = await run("list_parcels", { direction: "outbound_return", merchant });
    return result.parcels;
  };
  const returnsResult = await returns("flatpack demo");
  assert.deepEqual(
    returnsResult.map((p) => p.id),
    [d.id],
  );
  assert.deepEqual(await returns("Amazon Demo"), []);
  const { results } = await run("refresh_all_open");
  assert.equal(results.length, 4);
  assert.equal(results.filter((r) => !r.ok).length, 3);
  assert.equal(results.find((r) => r.id === b.id).status, "out_for_delivery");
  const refreshParcelResult = await run("refresh_parcel", { id: b.id });
  assert.equal(refreshParcelResult.changed, false);
  const { id } = d;
  const recordEventResult = await run("record_event", {
    id,
    event: {
      status: "refund_landed",
      amount: 24.5,
      at: "2026-03-08T12:00:00Z",
      detail: "Demo credit",
    },
  });
  const refunded = recordEventResult.parcel;
  assert.equal(refunded.refund.landedAt, "2026-03-08T12:00:00.000Z");
  assert.equal(refunded.refund.amount, 24.5);
  assert.equal(refunded.closedAt, null);
  await run("close_parcel", { id, reason: "Refund confirmed" });
  const listParcelsResult2 = await run("list_parcels");
  assert.equal(listParcelsResult2.parcels.length, 3);
  const searchParcelsResult = await run("search_parcels", { query: id });
  assert.equal(searchParcelsResult.parcels[0].reason, "Refund confirmed");
});
await test("mailbox lookback and replay, overdue and out of order", async () => {
  const { run } = setup();
  const scanGmailResult = await run("scan_gmail", { sinceDays: 1 });
  assert.equal(scanGmailResult.addedEvents, 1);
  const { ids, addedEvents } = await run("scan_gmail");
  assert.equal(addedEvents, 1);
  const setupResult = await setup().run("scan_gmail");
  assert.equal(setupResult.addedEvents, 2);
  const scanGmailResult2 = await run("scan_gmail");
  assert.equal(scanGmailResult2.addedEvents, 0);
  const getParcelResult = await run("get_parcel", { id: ids[0] });
  const p = getParcelResult.parcel;
  assert.equal(p.events.length, 2);
  assert.equal(p.status, "delayed");
  const listParcelsResult = await run("list_parcels");
  assert.equal(listParcelsResult.parcels.length, 1);
});
await test("forwarded history, duplicate, correction and patch", async () => {
  const { run, add } = setup();
  const { id } = await add({ ...base, event: shipped });
  await add(base);
  await add(base);
  const getParcelResult = await run("get_parcel", { id });
  const p = getParcelResult.parcel;
  assert.equal(p.events.length, 2);
  assert.equal(p.status, "shipped");
  const recordEventResult = await run("record_event", {
    id,
    event: {
      ...shipped,
      source: "forward",
      status: "exception",
      corrects: p.events[0].id,
    },
  });
  const fixed = recordEventResult.parcel;
  assert.equal(fixed.status, "exception");
  assert.equal(fixed.events.length, 3);
  const updateParcelResult = await run("update_parcel", { id, description: "Demo boxes" });
  assert.equal(updateParcelResult.parcel.description, "Demo boxes");
});
await test("null identities, split shipments and collisions", async () => {
  const { dispatch, add, run } = setup();
  const missing = { merchant: "Demo", event };
  const addResult = await add(missing);
  const addResult2 = await add(missing);
  assert.notEqual(addResult.id, addResult2.id);
  const p = await add(base);
  const addResult3 = await add({ ...base, trackingId: "X" });
  assert.equal(addResult3.id, p.id);
  const addResult4 = await add({ ...base, trackingId: "Y" });
  assert.notEqual(addResult4.id, p.id);
  const before = await run("list_parcels", { status: "all" });
  await inSequence([base, { ...base, trackingId: "X", merchant: "Other" }], async (input) => {
    assertFailure(await dispatch("add_parcel", input, true), "Ambiguous identity");
    assert.deepEqual(await run("list_parcels", { status: "all" }), before);
  });
});
await test("invalid inputs rejected without changes and manual URL inert", async () => {
  const { add, dispatch, run } = setup();
  await inSequence(
    [
      [{ carrier: "bogus" }, "Unknown carrier"],
      [{ event: { ...event, status: "unknown" } }, "Invalid event"],
      [{ event: { ...event, at: "2026-02-30T00:00:00Z" } }, "Invalid date"],
      [{ event: { ...event, source: "carrier_fixture" } }, "Reserved source"],
      [{ direction: "outbound_return" }, "Unknown parcel"],
      [{ manualUrl: "https://127.0.0.1" }, "Untrusted manual URL"],
      [{ manualUrl: "https://bad@dpd.invalid" }, "Untrusted manual URL"],
      [
        {
          manualUrl: ["javascript", "alert(1)"].join(":"),
        },
        "Untrusted manual URL",
      ],
    ],
    async ([change, message]) => {
      assertFailure(await dispatch("add_parcel", { ...base, ...change }, true), message);
      const listParcelsResult = await run("list_parcels", { status: "all" });
      assert.equal(listParcelsResult.parcels.length, 0);
    },
  );
  const url = "https://tracking.example.invalid/demo";
  const addResult = await add({ ...base, manualUrl: url });
  assert.equal(addResult.trackingUrl, url);
});
await test("new fake adapter via registry only, delivery closes inbound only, correction reopens", async (t) => {
  const { run, add } = setup();
  const previous = registry.get("fake");
  const detection = detect("FAKE1");
  t.after(() => {
    if (previous) {
      registry.set("fake", previous);
    } else {
      registry.delete("fake");
    }
    assert.equal(detect("FAKE1"), detection);
  });
  registry.set("fake", {
    detect: (id) => id.startsWith("FAKE"),
    async fetchStatus(id) {
      return await Promise.resolve(id);
    },
    normalize: (id) => ({
      status: id === "FAKE3" ? "garbage" : "delivered",
      at: "2026-03-03T11:00:00Z",
      detail: "Demo delivery",
    }),
  });
  assert.equal(detect("FAKE1"), "fake");
  const a = await add({ ...base, trackingId: "FAKE1" });
  const b = await add({
    ...base,
    trackingId: "FAKE2",
    direction: "outbound_return",
    originalId: a.id,
    expectedRefund: 9,
    currency: "EUR",
  });
  const c = await add({ ...base, trackingId: "FAKE3" });
  const { results } = await run("refresh_all_open");
  assert.equal(results.length, 3);
  assert.equal(results.filter((r) => r.ok).length, 2);
  assert.deepEqual(
    new Map(results.map(({ id, ok }) => [id, ok])),
    new Map([
      [a.id, true],
      [b.id, true],
      [c.id, false],
    ]),
  );
  const getParcelResult = await run("get_parcel", { id: c.id });
  assert.deepEqual(getParcelResult.parcel.events, c.events);
  const getParcelResult2 = await run("get_parcel", { id: a.id });
  const p = getParcelResult2.parcel;
  assert.ok(p.closedAt ?? "");
  const getParcelResult3 = await run("get_parcel", { id: b.id });
  const returned = getParcelResult3.parcel;
  assert.equal(returned.closedAt, null);
  assert.equal(returned.refund.status, "expected");
  assert.equal(returned.status, "delivered");
  const recordEventResult = await run("record_event", {
    id: a.id,
    event: { ...shipped, corrects: p.events[1].id },
  });
  assert.equal(recordEventResult.parcel.closedAt, null);
});
await test("tied milestones and later stale scans preserve delivery until corrected", async () => {
  const { run, add } = setup();
  const { id } = await add({
    ...base,
    event: { ...event, status: "delivered" },
  });
  await add(base);
  const p = await add({ ...base, event: shipped });
  assert.equal(p.status, "delivered");
  assert.equal(p.closedAt, null);
  const listParcelsResult = await run("list_parcels", { status: "delivered" });
  assert.equal(listParcelsResult.parcels[0].id, id);
});
await test("conflicting metadata update is atomic and failed refunds leave history intact", async () => {
  const { dispatch, add, run } = setup();
  const { id } = await add({ ...base, trackingId: "DEMO-A" });
  await add({ ...base, trackingId: "DEMO-B" });
  const updateParcelResult = await dispatch(
    "update_parcel",
    { id, trackingId: "DEMO-B", merchant: "Changed" },
    true,
  );
  assert.equal(updateParcelResult.ok, false);
  const dispatchResult = await dispatch(
    "record_event",
    { id, event: { ...event, status: "refund_landed", amount: 15 } },
    true,
  );
  assert.equal(dispatchResult.ok, false);
  const getParcelResult = await run("get_parcel", { id });
  const p = getParcelResult.parcel;
  assert.equal(p.events.length, 1);
  assert.equal(p.merchant, base.merchant);
  assert.equal(p.trackingId, "DEMO-A");
});

await test("approved updates preserve unrelated noncanonical parcel bodies", async () => {
  const a = seed([], base);
  const b = seed([], { ...base, orderId: "DEMO-2" });

  let stored;
  const call = mailSession([a, b], (sql) => {
    if (stored === undefined) {
      for (const p of [a, b]) {
        sql.exec("UPDATE parcels SET body=? WHERE id=?", pretty(p), p.id);
      }
      stored = null;
    } else {
      stored = sql.exec("SELECT body FROM parcels WHERE id=?", b.id).one().body;
    }
  });
  const syncParcelMailResult = await call("sync_parcel_mail", {}, true);
  assert.ok(syncParcelMailResult.ok);
  const input = { dataset: "synthetic", id: a.id, description: "Updated" };
  const result = await call("update_parcel", input, true);
  assert.ok(result.ok, JSON.stringify(result));
  const getParcelResult = await call("get_parcel", { id: a.id });
  assert.equal(getParcelResult.value.parcel.description, "Updated");
  const syncParcelMailResult2 = await call("sync_parcel_mail", {}, true);
  assert.ok(syncParcelMailResult2.ok);
  assert.equal(stored, pretty(b));
});

await Promise.all(
  Array.from(["update", "reformat", "insert", "checkpoint"], async (change) => {
    await test(`sync rejects concurrent ${change} and retains retry window`, async () => {
      const a = seed([], base);
      const b = seed([], { ...base, orderId: "DEMO-2" });
      let pending;
      const call = mailSession([a], undefined, (sql) => {
        pending = z
          .looseObject({ end: z.number() })
          .parse(
            JSON.parse(z.string().parse(sql.exec("SELECT state FROM parcel_sync").one().state)),
          );
        if (change === "update") {
          sql.exec("UPDATE parcels SET body=?", JSON.stringify({ ...a, description: "Other" }));
        } else if (change === "reformat") {
          sql.exec("UPDATE parcels SET body=?", JSON.stringify(a, null, 2));
        } else if (change === "insert") {
          sql.exec("INSERT INTO parcels VALUES(?,?)", b.id, JSON.stringify(b));
        } else {
          sql.exec("UPDATE parcel_sync SET state=?", JSON.stringify({ ...pending, end: 123 }));
        }
      });
      const result = await call("sync_parcel_mail", {}, true);
      assertFailure(result, "Parcel sync incomplete. Retry the saved window.");
      const parcelMailStatusResult = await call("parcel_mail_status");
      const status = parcelMailStatusResult.value;
      assert.equal(status.through, null);
      assert.equal(status.retryEnd, change === "checkpoint" ? 123 : pending.end);
      const listParcelsResult = await call("list_parcels", { dataset: "synthetic", status: "all" });
      const rows = listParcelsResult.value.parcels;
      assert.equal(rows.length, change === "insert" ? 2 : 1);
      if (change === "update") {
        assert.equal(rows[0].description, "Other");
      }
    });
  }),
);

await test("SQL reports affected rows for checkpoint, ignored insert, delete and read", async () => {
  const counts = [];
  let retry = false;
  const call = mailSession(
    [seed([], base), seed([], base)],
    (sql) => {
      if (!retry) {
        return;
      }
      for (const q of [
        "UPDATE parcel_sync SET state=state WHERE id=1",
        "INSERT OR IGNORE INTO parcel_sync SELECT * FROM parcel_sync",
        "DELETE FROM parcels",
        "SELECT state FROM parcel_sync",
      ]) {
        counts.push(sql.exec(q).rowsWritten);
      }
    },
    () => {
      if (!retry) {
        throw new Error("Page unavailable");
      }
    },
  );
  const syncParcelMailResult = await call("sync_parcel_mail", {}, true);
  assert.equal(syncParcelMailResult.ok, false);
  retry = true;
  const syncParcelMailResult2 = await call("sync_parcel_mail", {}, true);
  assert.ok(syncParcelMailResult2.ok);
  assert.deepEqual(counts, [1, 0, 2, 0]);
});

await test("reject a damaged persisted parcel on read and before an approved change", async () => {
  const dispatch = session([{ id: "damaged" }]);
  const read = await dispatch("list_parcels", { dataset: "synthetic" });
  assert.equal(read.ok, false);
  assert.equal(read.error._tag, "HostOperationFailed");
  const write = await dispatch("add_parcel", { ...base, dataset: "synthetic" }, true);
  assert.equal(write.ok, false);
  assert.equal(write.error._tag, "HostOperationFailed");
});

import { inSequence } from "./test-sequence.ts";
import { ledger, verifyRetry } from "./ledger.fixture.mjs";
import { session } from "./host.ts";
import { message, order, now, mock, single } from "./mail.fixture.ts";
import { newRows } from "./worker.fixture.ts";
import { add, close, record } from "./app/domain.ts";
import { verified } from "./app/mail.ts";
import test from "node:test";
import assert from "node:assert/strict";

const track = "Tracking: TEST12345";
const manual = {
  dataset: "personal",
  merchant: "IKEA",
  orderId: "DEMO-100",
  event: {
    source: "email_manual",
    status: "ordered",
    detail: "ordered",
    at: new Date(now - 3_600_000).toISOString(),
  },
};
await test("three hour schedule declared and missing link fails closed", async () => {
  const call = session();
  const callResult = await call();
  const tool = callResult.value.tools.find((t) => t.name === "sync_parcel_mail");
  assert.equal(tool.schedules[0].timing.milliseconds, 10_800_000);
  const result = await call("sync_parcel_mail", {}, true);
  assert.equal(result.ok, false);
  assert.equal(result.error.message, "Link exactly one personal read-only Gmail account");
  assert.equal(verified.size, 0);
});
await test("fixed retry, archived read order, tracking dispatch, DPD Ireland delivery and replay", async () => {
  const { run, call, rows, queries, put, fail } = mock();
  put(
    message("msg1", 0, "Order confirmed"),
    message("msg2", 0, "Your order has been dispatched", `${order}\n${track}`, now + 1000),
  );
  fail(true);
  const syncParcelMailResult = await call("sync_parcel_mail", {}, true);
  assert.equal(syncParcelMailResult.ok, false);
  const checkpoint = await run("parcel_mail_status");
  assert.equal(checkpoint.through, null);
  assert.ok(checkpoint.retryEnd ?? 0);
  const rowsResult = await rows();
  assert.equal(rowsResult.length, 0);
  fail(false);
  const runResult = await run();
  assert.equal(runResult.through, checkpoint.retryEnd);
  assert.equal(queries[0], queries[2]);
  put(message("msg3", 4, "Delivery confirmation", track, now + 2000));
  const runResult2 = await run();
  assert.equal(runResult2.processed, 1);
  const runResult3 = await run();
  assert.equal(runResult3.processed, 0);
  const [p] = await rows();
  assert.equal(p.carrier, "dpd_ie");
  assert.equal(p.status, "delivered");
  assert.deepEqual(
    p.events.map((e) => e.status),
    ["ordered", "shipped", "delivered"],
  );
});
await test("manual seed plus overlapping IDs, normalized event repeats, stale order and legacy isolation", async () => {
  const { run, rows, put } = mock();
  await run("add_parcel", manual);
  await run("add_parcel", {
    ...manual,
    dataset: "synthetic",
    event: { ...manual.event, source: "manual" },
  });
  put(
    message("a", 0, "Order confirmation"),
    message("b", 0, "Dispatch confirmation"),
    message("c", 0, "Dispatch confirmation", order, now + 2000),
  );
  await run();
  put(message("d", 0, "Order confirmation", order, now + 3000));
  await run();
  const [p] = await rows();
  assert.equal(p.events.length, 2);
  assert.equal(p.status, "shipped");
  const listParcelsResult = await run("list_parcels", { dataset: "synthetic" });
  assert.equal(listParcelsResult.parcels[0].events.length, 1);
});
await test("return receipt and confirmed matching refund only, no automatic closure", async () => {
  const { run, rows, put } = mock();
  await run("add_parcel", {
    ...manual,
    direction: "outbound_return",
    currency: "EUR",
    expectedRefund: 12,
    event: { ...manual.event, status: "return_pending" },
  });
  put(
    message("a", 0, "Return received"),
    message("b", 0, "Refund credited", `${order}\nRefund amount: EUR 13.00`),
  );
  const runResult = await run();
  assert.equal(runResult.flagged, 1);
  const [priorRefund] = await rows();
  assert.equal(priorRefund.refund.landedAt, null);
  put(message("c", 0, "Refund credited", `${order}\nRefund amount: EUR 12.00`, now + 1000));
  await run();
  await run();
  const [p] = await rows();
  assert.equal(p.refund.amount, 12);
  assert.equal(p.events.length, 3);
  assert.equal(p.closedAt, null);
});
await test("ambiguous order and return, unsupported sender, failed authentication, missing evidence", async () => {
  const { run, rows, put } = mock();
  await run("add_parcel", manual);
  await run("add_parcel", {
    ...manual,
    direction: "outbound_return",
    event: { ...manual.event, status: "return_pending" },
  });
  const fake = message("x", 0, "Order confirmed");
  fake.payload.headers[1].value = "mx.google.com; dmarc=fail header.from=example.invalid";
  const before = await rows();
  const cases = [
    [fake, "unverified_sender"],
    [message("z", 9, "Order confirmed"), "unverified_sender"],
    [message("b", 0, "Dispatch confirmation"), "ambiguous_match"],
    [message("c", 3, "Order confirmation", ""), "missing_identity"],
    [message("d", 2, "Not delivered"), "uncertain_status"],
  ];
  let flagged = 0;
  await inSequence(cases, async ([mail, reason]) => {
    put(mail);
    const result = await run();
    assert.equal(result.processed, 1);
    assert.equal(result.flagged, 1);
    flagged += result.flagged;
    const parcelMailStatusResult = await run("parcel_mail_status");
    assert.equal(parcelMailStatusResult.review.at(-1).reason, reason);
    assert.deepEqual(await rows(), before);
  });
  assert.equal(flagged, 5);
  const runResult = await run();
  assert.equal(runResult.processed, 0);
  const rowsResult = await rows();
  assert.equal(rowsResult.length, 2);
  assert.deepEqual(await rows(), before);
  const s = await run("parcel_mail_status");
  assert.equal(s.review.length, 5);
  assert.doesNotMatch(JSON.stringify(s), /DEMO|example.invalid/u);
});
await test("Harry Corry, Amazon, Scatter Box, An Post and stale higher timestamp", async () => {
  const { run, rows, put } = mock();
  put(
    message("x", 1, "Dispatch confirmation", `${order}\n${track}`),
    message("y", 2, "Order confirmation"),
    message("z", 3, "Order confirmed"),
  );
  await run();
  put(
    message("a", 1, "Order confirmation", order, now + 1000),
    message("b", 5, "Out for delivery", track, now + 2000),
  );
  const runResult = await run();
  assert.equal(runResult.flagged, 1);
  const result = await rows();
  assert.equal(result.length, 3);
  assert.equal(result.find((p) => p.carrier === "an_post").status, "out_for_delivery");
});
await test("fixed epoch window rejects adjacent messages and unseen events are retried", async (t) => {
  const end = 1_740_000_000_000;
  const start = end - 9 * 3_600_000;
  t.mock.timers.enable({ apis: ["Date"], now: end });
  const distant = mock();
  distant.put(
    message("old", 0, "Order confirmed", order, Date.now() - 11 * 3_600_000),
    message("future", 0, "Order confirmed", order, Date.now() + 3_600_000),
  );
  const runResult = await distant.run();
  assert.equal(runResult.processed, 0);
  const rowsResult = await distant.rows();
  assert.equal(rowsResult.length, 0);
  const { put, run, rows } = mock();
  put(
    message("before", 0, "Order confirmed", "Order #DEMO-099", start - 1),
    message("start", 0, "Order confirmed", order, start),
    message("last", 0, "Order confirmed", "Order #DEMO-101", end - 1),
    message("end", 0, "Order confirmed", "Order #DEMO-102", end),
  );
  const orders = async () => {
    const saved = await rows();
    return saved.map((p) => p.orderId).toSorted((a, b) => String(a).localeCompare(String(b)));
  };
  const runResult2 = await run();
  assert.equal(runResult2.processed, 2);
  assert.deepEqual(await orders(), ["DEMO-100", "DEMO-101"]);
  t.mock.timers.tick(1000);
  const runResult3 = await run();
  assert.equal(runResult3.processed, 1);
  assert.deepEqual(await orders(), ["DEMO-100", "DEMO-101", "DEMO-102"]);
  const runResult4 = await run();
  assert.equal(runResult4.processed, 0);
});

const part = (body, disposition = "inline") => ({
  mimeType: "text/plain",
  headers: [{ name: "cOnTeNt-DisPosition", value: disposition }],
  body: { data: Buffer.from(body).toString("base64url") },
});
const multipart = (...parts) => {
  const m = message("parts", 0, "Order confirmed");
  m.payload = { headers: m.payload.headers, mimeType: "multipart/mixed", parts };
  return m;
};
await test("unnamed attachment cannot supply an order", async () => {
  const { put, run, rows } = mock();
  put(multipart(part(order, "attachment")));
  const runResult = await run();
  assert.equal(runResult.flagged, 1);
  const parcelMailStatusResult = await run("parcel_mail_status");
  assert.equal(parcelMailStatusResult.review[0].reason, "missing_identity");
  assert.deepEqual(await rows(), []);
});
await test("inline identity survives named, mixed-case and nested attachments", async () => {
  const { put, run, rows } = mock();
  const other = "Order #DEMO-200";
  put(
    multipart(
      part(order),
      { ...part(other), filename: "note.txt" },
      part(other, "attachment (document); filename=note.txt"),
      part(other, " AtTaChMeNt ; filename=note.txt"),
      { ...multipart(part(other)).payload, headers: part("", "attachment").headers },
      part(other.padEnd(75_001), "attachment"),
    ),
  );
  const runResult = await run();
  assert.equal(runResult.flagged, 0);
  const rowsResult = await rows();
  assert.deepEqual(
    rowsResult.map((p) => p.orderId),
    ["DEMO-100"],
  );
});
await Promise.all(
  Array.from([false, true], async (nested) => {
    await test(`oversized inline conflict blocks subject identity, nested=${nested}`, async () => {
      const { put, run, rows } = mock();
      const body = "Order #DEMO-200".padEnd(75_001);
      const m = nested ? multipart(multipart(part(body)).payload) : message("big", 0, "", body);
      m.payload.headers[2].value = `Order confirmed ${order}`;
      put(m);
      const runResult = await run();
      assert.equal(runResult.flagged, 1);
      assert.deepEqual(await rows(), []);
      const runResult2 = await run();
      assert.equal(runResult2.processed, 0);
    });
  }),
);
await test("100000 encoded characters are still readable", async () => {
  const { put, run, rows } = mock();
  const m = message("limit", 0, "Order confirmed", order.padEnd(75_000));
  assert.equal(m.payload.body.data.length, 100_000);
  put(m);
  const runResult = await run();
  assert.equal(runResult.flagged, 0);
  const [limit] = await rows();
  assert.equal(limit.orderId, "DEMO-100");
});

await Promise.all(
  Array.from(["canceled", "cancelled", "unsuccessful"], async (word) => {
    await test(`delivery confirmation ${word} cannot deliver or notify`, async (t) => {
      const rows = [add([], manual)];
      const { read, sync } = ledger(t, rows);
      const get = single(message("negative", 0, `Delivery confirmation ${word}`));
      const syncResult = await sync(get);
      assert.equal(syncResult.flagged, 1);
      const readResult = await read();
      assert.equal(Object.values(readResult.state.review)[0].reason, "uncertain_status");
      const readResult2 = await read();
      assert.deepEqual(readResult2.rows, rows);
      const readResult3 = await read();
      assert.deepEqual(readResult3.outbox, []);
      const syncResult2 = await sync(get);
      assert.equal(syncResult2.processed, 0);
    });
  }),
);
await test("only merchant orders and shipments create unmatched parcels", async () => {
  await inSequence(
    [
      "Order confirmed",
      "Dispatch confirmation",
      "Out for delivery",
      "Delivery confirmation",
      "Return requested",
      "Return received",
      "Refund credited",
    ],
    async (title) => {
      await inSequence([0, 4], async (brand) => {
        const { put, run, rows } = mock();
        put(message("x", brand, title, `${order}\n${track}`));
        const creates = !brand && ["Order confirmed", "Dispatch confirmation"].includes(title);
        const runResult = await run();
        assert.equal(runResult.flagged, creates ? 0 : 1, title);
        const rowsResult = await rows();
        assert.equal(rowsResult.length, creates ? 1 : 0, title);
      });
    },
  );
});
await Promise.all(
  Array.from(
    [".50", ",50", "EUR", "0", " EUR 15.00", "\nRefund amount: EUR 13.00.50"],
    async (suffix) => {
      await test(`incomplete refund token 12.00${suffix} cannot record payment`, async () => {
        const { run, put, rows } = mock();
        await run("add_parcel", {
          ...manual,
          direction: "outbound_return",
          currency: "EUR",
          expectedRefund: 12,
          event: { ...manual.event, status: "return_pending" },
        });
        const before = await rows();
        put(message("refund", 0, "Refund credited", `${order}\nRefund amount: EUR 12.00${suffix}`));
        const runResult = await run();
        assert.equal(runResult.flagged, 1);
        const parcelMailStatusResult = await run("parcel_mail_status");
        assert.equal(parcelMailStatusResult.review[0].reason, "check_refund");
        assert.deepEqual(await rows(), before);
      });
    },
  ),
);
await test("same-status dispatch enriches generic carrier once without an event", async () => {
  const { put, run, rows } = mock();
  put(message("merchant", 0, "Dispatch confirmation", `${order}\n${track}`));
  await run();
  const [before] = await rows();
  assert.equal(before.carrier, "generic");
  put(message("dpd", 4, "Dispatch confirmation", track));
  const runResult = await run();
  assert.equal(runResult.flagged, 0);
  const [after] = await rows();
  assert.equal(after.carrier, "dpd_ie");
  assert.deepEqual(after.events, before.events);
  const runResult2 = await run();
  assert.equal(runResult2.processed, 0);
  assert.deepEqual(await rows(), [after]);
  put(message("conflict", 5, "Dispatch confirmation", track));
  const runResult3 = await run();
  assert.equal(runResult3.flagged, 1);
  assert.deepEqual(await rows(), [after]);
});
await Promise.all(
  Array.from(["closed", "ambiguous"], async (kind) => {
    await test(`${kind} shipment cannot be enriched`, async (t) => {
      const rows = newRows();
      const seed = {
        ...manual,
        trackingId: "TEST12345",
        event: { ...manual.event, status: "shipped" },
      };
      const p = add(rows, seed);
      if (kind === "closed") {
        close(p, "Done");
      } else {
        add(rows, { ...seed, carrier: "an_post", orderId: "DEMO-200" });
      }
      const { sync, read } = ledger(t, rows);
      const syncResult = await sync(single(message("dpd", 4, "Dispatch confirmation", track)));
      assert.equal(syncResult.flagged, 1);
      const readResult = await read();
      assert.deepEqual(readResult.rows, rows);
      const readResult2 = await read();
      assert.equal(
        Object.values(readResult2.state.review)[0].reason,
        kind === "closed" ? "identity_conflict" : "ambiguous_match",
      );
    });
  }),
);

await Promise.all(
  Array.from([null, "", {}, 0, false], async (messages) => {
    await test(`invalid message list ${JSON.stringify(messages)} preserves retry`, async (t) => {
      await verifyRetry(
        t,
        async () => await Promise.resolve({ messages, resultSizeEstimate: 0 }),
        /Invalid page/u,
      );
    });
  }),
);
await test("omitted list requires a zero estimate", async (t) => {
  const { sync } = ledger(t);
  await assert.rejects(
    sync(async () => await Promise.resolve({})),
    /Invalid page/u,
  );
  const syncResult = await sync(async () => await Promise.resolve({ resultSizeEstimate: 0 }));
  assert.equal(syncResult.processed, 0);
});
await Promise.all(
  Array.from([undefined, null, 123, ["abc"]], async (id) => {
    await test(`invalid id ${JSON.stringify(id)} fails before detail requests`, async (t) => {
      let calls = 0;
      await verifyRetry(
        t,
        async () => {
          calls += 1;
          return await Promise.resolve({
            messages: [{ id: "valid" }, id === undefined ? {} : { id }],
          });
        },
        /Invalid message$/u,
      );
      assert.equal(calls, 1);
    });
  }),
);
await test("shuffled pages apply oldest first after retry and preserve previous review", async () => {
  const { put, run, rows, fail, call } = mock();
  put(message("review", 9, "Order confirmed"));
  await run();
  const parcelMailStatusResult = await run("parcel_mail_status");
  const before = parcelMailStatusResult.review;
  put(
    message("delivery", 0, "Delivery confirmation", order, now + 1000),
    message("order", 0, "Order confirmed"),
  );
  fail(true);
  const syncParcelMailResult = await call("sync_parcel_mail", {}, true);
  assert.equal(syncParcelMailResult.ok, false);
  const checkpoint = await run("parcel_mail_status");
  fail(false);
  const result = await run();
  assert.equal(result.through, checkpoint.retryEnd);
  assert.equal(result.processed, 2);
  assert.equal(result.flagged, 0);
  const [retried] = await rows();
  assert.deepEqual(
    retried.events.map((e) => e.status),
    ["ordered", "delivered"],
  );
  const runResult = await run();
  assert.equal(runResult.processed, 0);
  const parcelMailStatusResult2 = await run("parcel_mail_status");
  assert.deepEqual(parcelMailStatusResult2.review, before);
});
await test("equal timestamps use message ID order and duplicate IDs load once", async (t) => {
  const { read, sync } = ledger(t);
  let details = 0;
  const result = await sync(async (url) => {
    assert.ok(typeof url === "string");
    const id = new URL(url).pathname.split("/").at(-1);
    assert.ok(id !== undefined && id.length > 0);
    if (id === "messages") {
      return { messages: [{ id: "a" }, { id: "b" }, { id: "a" }] };
    }
    details += 1;
    return await Promise.resolve(
      message(id, 0, id === "a" ? "Order confirmed" : "Delivery confirmation"),
    );
  });
  assert.equal(details, 2);
  assert.equal(result.flagged, 0);
  const readResult = await read();
  assert.equal(readResult.rows[0].events.length, 2);
});
await test("internal UUID failure retries the same order without persisting a review", async (t) => {
  t.mock.method(
    crypto,
    "randomUUID",
    () => {
      throw new Error("UUID failed");
    },
    { times: 1 },
  );
  await verifyRetry(t, single(message("retry", 0, "Order confirmed")), /UUID failed/u);
});
await test("already recorded manual refund remains a validation conflict", async (t) => {
  const rows = newRows();
  const p = add(rows, {
    ...manual,
    direction: "outbound_return",
    currency: "EUR",
    expectedRefund: 12,
    event: { ...manual.event, status: "return_pending" },
  });
  record(p, { ...manual.event, source: "manual", status: "refund_landed", amount: 12 });
  const { read, sync } = ledger(t, rows);
  const m = message("refund", 0, "Refund credited", `${order}\nRefund amount: EUR 12.00`);
  const syncResult = await sync(single(m));
  assert.equal(syncResult.flagged, 1);
  const readResult = await read();
  assert.equal(Object.values(readResult.state.review)[0].reason, "validation_conflict");
  const readResult2 = await read();
  assert.deepEqual(readResult2.rows, rows);
});

await test("malformed nested message retains the retry window", async (t) => {
  const malformed = {
    id: "broken",
    internalDate: String(now),
    payload: { parts: [{ headers: [{ name: "From", value: 42 }] }] },
  };
  await verifyRetry(
    t,
    async (url) =>
      await Promise.resolve(
        new URL(url).pathname.endsWith("/messages")
          ? { messages: [{ id: malformed.id }] }
          : malformed,
      ),
    /Incomplete message/u,
  );
});

await test("confirmed delivery persists one matching notice across replay", async (t) => {
  const original = add([], manual);
  const { read, sync } = ledger(t, [original]);
  const delivery = single(message("delivered", 0, "Delivery confirmation"));
  await sync(delivery);
  const first = await read();
  const event = first.rows[0]?.events.find((e) => e.status === "delivered");
  assert.ok(event);
  assert.deepEqual(first.outbox, [
    {
      id: event.id,
      parcel: original.id,
      kind: "parcel.status_changed",
      status: "delivered",
      at: event.at,
    },
  ]);
  await sync(delivery);
  const replay = await read();
  assert.deepEqual(replay.outbox, first.outbox);
  assert.deepEqual(replay.rows, first.rows);
});

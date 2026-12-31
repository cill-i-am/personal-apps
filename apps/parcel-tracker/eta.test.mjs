import { database } from "./fixture-db.ts";
import { empty, verified } from "./app/mail.ts";
import { Store } from "./store.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { add, record, view } from "./app/domain.ts";
import { ledger, verifyRetry } from "./ledger.fixture.mjs";
import { message, now, order, rules, single } from "./mail.fixture.ts";
import { inSequence } from "./test-sequence.ts";

const tracking = "Tracking: TEST12345";
const eta = "Estimated delivery: 2099-03-02";
const shipment = () =>
  add([], {
    dataset: "personal",
    merchant: "IKEA",
    orderId: "DEMO-100",
    trackingId: "TEST12345",
    carrier: "dpd_ie",
    event: {
      source: "email_manual",
      status: "shipped",
      detail: "shipped",
      at: new Date(now - 1000).toISOString(),
    },
  });

await test("carrier ETA enriches manual dispatch once before delivery and replay", async (t) => {
  const seed = shipment();
  const { read, sync } = ledger(t, [seed]);
  const estimate = single(message("eta", 4, "Estimated delivery", `${tracking}\n${eta}`));
  const result = await sync(estimate);
  assert.equal(result.flagged, 0);
  const updated = await read();
  assert.equal(updated.rows[0].expectedDate, "2099-03-02");
  assert.deepEqual(updated.rows[0].events, seed.events);
  assert.deepEqual(updated.outbox, []);
  await sync(single(message("copy", 4, "Dispatch confirmation", `${tracking}\n${eta}`)));
  const copy = await read();
  assert.deepEqual(copy.rows, updated.rows);
  const delivery = single(message("proof", 4, "Delivery confirmation", tracking, now + 1000));
  await sync(delivery);
  const delivered = await read();
  assert.equal(delivered.rows[0].events.length, 2);
  assert.equal(delivered.rows[0].expectedDate, "2099-03-02");
  assert.equal(delivered.outbox.length, 1);
  assert.equal(delivered.outbox[0].id, delivered.rows[0].events[1].id);
  await sync(single(message("repeat", 4, "Delivery confirmation", tracking, now + 2000)));
  const replay = await sync(delivery);
  assert.equal(replay.processed, 0);
  const after = await read();
  assert.deepEqual(after.rows, delivered.rows);
  assert.deepEqual(after.outbox, delivered.outbox);
});

await test("dispatch captures an explicit date and conflicting or invalid estimates cannot overwrite it", async (t) => {
  const { read, sync } = ledger(t);
  await sync(
    single(message("dispatch", 0, "Dispatch confirmation", `${order}\n${tracking}\n${eta}`)),
  );
  const before = await read();
  assert.equal(before.rows[0].expectedDate, "2099-03-02");
  await inSequence(
    [
      "2099-02-29",
      "2099-03-03",
      "tomorrow",
      "03/02/2099",
      "2099-03-02 to 2099-03-04",
      "2099-03-02\nETA: tomorrow",
    ],
    async (value) => {
      const result = await sync(
        single(
          message(crypto.randomUUID(), 4, "Dispatch confirmation", `${tracking}\nETA: ${value}`),
        ),
      );
      assert.equal(result.flagged, 1);
    },
  );
  const after = await read();
  assert.deepEqual(after.rows, before.rows);
  assert.deepEqual(after.outbox, before.outbox);
});

await test("delivery before dispatch or with contradictory carrier evidence needs review", async (t) => {
  const seed = shipment();
  const { read, sync } = ledger(t, [seed]);
  await sync(single(message("early", 4, "Delivery confirmation", tracking, now - 2000)));
  await sync(single(message("other", 4, "Delivery confirmation", `${tracking}\nCarrier: An Post`)));
  const after = await read();
  assert.equal(Object.keys(after.state.review).length, 2);
  assert.deepEqual(after.rows, [seed]);
  assert.deepEqual(after.outbox, []);
});

await test("manual delivery is not duplicated by subsequent mail proof", async (t) => {
  const seed = shipment();
  record(seed, { status: "delivered", detail: "received", at: new Date(now).toISOString() });
  const { read, sync } = ledger(t, [seed]);
  await sync(single(message("proof", 4, "Delivery confirmation", tracking, now + 1000)));
  const after = await read();
  assert.deepEqual(after.rows, [seed]);
  assert.deepEqual(after.outbox, []);
});

await test("malformed internal date cannot silently advance the cursor", async (t) => {
  const bad = message("bad", 0, "Order confirmed");
  bad.internalDate = "";
  await verifyRetry(t, single(bad), /Incomplete message/u);
});

await test("clock rollback cannot move a completed cursor backwards", async (t) => {
  const { read, sync } = ledger(t);
  const get = single(message("seed", 0, "Order confirmed"));
  const result = await sync(get);
  const before = await read();
  await assert.rejects(sync(get, result.through - 1));
  assert.deepEqual(await read(), before);
});

await test("disabled sender rules leave a manual shipment and null checkpoint untouched", async (t) => {
  const fixture = database(t);
  const store = new Store(fixture, "fixture");
  const seed = { rows: [shipment()], state: empty(), outbox: [], dismissed: [] };
  fixture.db.prepare("INSERT INTO ledger VALUES ('fixture',1,?)").run(JSON.stringify(seed));
  const before = await store.load();
  await assert.rejects(
    store.reconcile(() => {
      assert.fail("unexpected mailbox read");
    }, verified),
    /Sender verification required/u,
  );
  assert.deepEqual(await store.load(), before);
});

await test("prospective delivery and merchant carrier mismatch cannot confirm arrival", async (t) => {
  const seed = shipment();
  const { read, sync } = ledger(t, [seed]);
  await sync(single(message("expected", 4, "Delivery confirmation expected tomorrow", tracking)));
  await sync(single(message("merchant", 0, "Delivery confirmation", `${order}\nCarrier: An Post`)));
  const after = await read();
  assert.equal(Object.keys(after.state.review).length, 2);
  assert.deepEqual(after.rows, [seed]);
  assert.deepEqual(after.outbox, []);
});
await test("only affirmative delivery subjects are proof", async (t) => {
  const seed = shipment();
  const { read, sync } = ledger(t, [seed]);
  await inSequence(
    [
      "Delivery confirmation requested",
      "Please send delivery confirmation",
      "Delivery confirmation required",
      "Confirm your parcel has been delivered",
      "Delivery confirmation reminder",
    ],
    async (title) => {
      const result = await sync(single(message(crypto.randomUUID(), 4, title, tracking)));
      assert.equal(result.flagged, 1, title);
    },
  );
  const before = await read();
  assert.deepEqual(before.rows, [seed]);
  assert.deepEqual(before.outbox, []);
  await sync(single(message("affirmative", 4, "Your parcel has been delivered!", tracking)));
  const after = await read();
  assert.equal(view(after.rows[0]).status, "delivered");
  assert.equal(after.outbox.length, 1);
});
await test("indented carrier conflicts and blank or repeated declarations cannot authorize proof", async (t) => {
  const seed = shipment();
  const { read, sync } = ledger(t, [seed]);
  await inSequence(
    [
      "  Carrier: An Post",
      "\tCourier : An Post",
      "Delivered by:",
      "Carrier: DPD\n  Carrier: An Post",
    ],
    async (body) => {
      const result = await sync(
        single(message(crypto.randomUUID(), 4, "Delivery confirmation", `${tracking}\n${body}`)),
      );
      assert.equal(result.flagged, 1, body);
    },
  );
  const after = await read();
  assert.deepEqual(after.rows, [seed]);
  assert.deepEqual(after.outbox, []);
});
await inSequence([0, 2], async (brand) => {
  await test(`merchant ${brand} preserves explicit carrier over defaults and rejects another carrier`, async (t) => {
    const { read, sync } = ledger(t);
    await sync(
      single(
        message(
          "merchant",
          brand,
          "Dispatch confirmation",
          `${order}\n${tracking}\nCarrier: An Post`,
        ),
      ),
    );
    const before = await read();
    assert.equal(before.rows[0].carrier, "an_post");
    const wrong = await sync(single(message("wrong", 4, "Delivery confirmation", tracking)));
    assert.equal(wrong.flagged, 1);
    const after = await read();
    assert.deepEqual(after.rows, before.rows);
    assert.deepEqual(after.outbox, before.outbox);
    await sync(single(message("right", 5, "Delivery confirmation", tracking, now + 1000)));
    const done = await read();
    assert.equal(view(done.rows[0]).status, "delivered");
    assert.equal(done.rows[0].carrier, "an_post");
  });
});
await test("an ETA can bind a generic shipment to the declared carrier without a new status", async (t) => {
  const seed = shipment();
  seed.carrier = "generic";
  const { read, sync } = ledger(t, [seed]);
  await sync(
    single(
      message("eta", 0, "Estimated delivery", `${order}\n${tracking}\n  Courier: An Post\n${eta}`),
    ),
  );
  const after = await read();
  assert.equal(after.rows[0].carrier, "an_post");
  assert.equal(after.rows[0].expectedDate, "2099-03-02");
  assert.deepEqual(after.rows[0].events, seed.events);
  assert.deepEqual(after.outbox, []);
});
await test("a late historical dispatch preserves delivery, replay and the original notice", async (t) => {
  const { read, sync } = ledger(t);
  await sync(single(message("first", 0, "Order confirmed", `${order}\n${tracking}`, now - 2000)));
  await sync(single(message("final", 4, "Delivery confirmation", tracking)));
  const before = await read();
  await sync(single(message("older", 4, "Dispatch confirmation", tracking, now - 1000)));
  await sync(single(message("repeat", 4, "Dispatch confirmation", tracking, now - 1000)));
  const after = await read();
  assert.equal(view(after.rows[0]).status, "delivered");
  assert.deepEqual(
    after.rows[0].events.map((e) => e.status),
    ["ordered", "delivered", "shipped"],
  );
  assert.deepEqual(after.outbox, before.outbox);
});
await test("a duplicate of corrected delivery cannot resurrect it, later proof can", async (t) => {
  const seed = shipment();
  record(
    seed,
    { status: "delivered", detail: "delivered", at: new Date(now).toISOString() },
    "gmail",
  );
  record(seed, {
    status: "shipped",
    detail: "correction",
    at: new Date(now + 1000).toISOString(),
    corrects: seed.events[1].id,
  });
  const { read, sync } = ledger(t, [seed]);
  await sync(single(message("old", 4, "Delivery confirmation", tracking)));
  const after = await read();
  assert.deepEqual(after.rows, [seed]);
  assert.deepEqual(after.outbox, []);
  await sync(single(message("new", 4, "Delivery confirmation", tracking, now + 2000)));
  const done = await read();
  assert.equal(view(done.rows[0]).status, "delivered");
  assert.equal(done.outbox.length, 1);
});
await test("colliding order and tracking keys cannot apply an ETA", async (t) => {
  const a = shipment();
  const b = shipment();
  b.orderId = "DEMO-200";
  b.trackingId = "OTHER12345";
  const { read, sync } = ledger(t, [a, b]);
  const result = await sync(
    single(message("collision", 0, "Estimated delivery", `${order}\nTracking: OTHER12345\n${eta}`)),
  );
  assert.equal(result.flagged, 1);
  const after = await read();
  assert.deepEqual(after.rows, [a, b]);
  assert.deepEqual(after.outbox, []);
});
await test("oversized persisted window fails before mailbox reads and leaves the exact checkpoint", async (t) => {
  const fixture = database(t);
  const store = new Store(fixture, "fixture");
  const through = Math.floor(now / 1000);
  const seed = {
    rows: [shipment()],
    state: { ...empty(), through, end: through + 10_801 },
    outbox: [],
    dismissed: [],
  };
  fixture.db.prepare("INSERT INTO ledger VALUES ('fixture',1,?)").run(JSON.stringify(seed));
  const before = await store.load();
  let calls = 0;
  await assert.rejects(
    store.reconcile(
      async () => {
        calls += 1;
        return await Promise.resolve({});
      },
      rules,
      through + 10_802,
    ),
  );
  assert.equal(calls, 0);
  assert.deepEqual(await store.load(), before);
});
await test("an affirmative subject cannot override contradictory delivery evidence", async (t) => {
  const seed = shipment();
  const { read, sync } = ledger(t, [seed]);
  await inSequence(
    [
      "Your parcel has not been delivered",
      "Delivery attempt failed",
      "Delivery rescheduled",
      "Please confirm receipt",
      "Your parcel hasn’t been delivered",
    ],
    async (line) => {
      const result = await sync(
        single(message(crypto.randomUUID(), 4, "Delivery confirmation", `${tracking}\n${line}`)),
      );
      assert.equal(result.flagged, 1, line);
    },
  );
  const after = await read();
  assert.deepEqual(after.rows, [seed]);
  assert.deepEqual(after.outbox, []);
});
await test("whitespace cannot hide a second expected date", async (t) => {
  const seed = shipment();
  const { read, sync } = ledger(t, [seed]);
  const result = await sync(
    single(
      message(
        "spaced",
        4,
        "Estimated delivery",
        `${tracking}\nETA: 2099-03-02\nExpected delivery : 2099-03-04`,
      ),
    ),
  );
  assert.equal(result.flagged, 1);
  const after = await read();
  assert.deepEqual(after.rows, [seed]);
  assert.deepEqual(after.outbox, []);
});

import { inSequence } from "./test-sequence.ts";
import { destination, drift, database } from "./fixture-db.ts";
import { z } from "zod";
import assert from "node:assert/strict";
import test from "node:test";
import { initialLoad, project } from "./cutover.ts";
import { mailbox, runDemo, sandbox } from "./sandbox.ts";
import { Store, present } from "./store.ts";

const at = "2026-01-01T23:59:59.000Z";
const source = Array.from({ length: 4 }, (_, i) => ({
  dataset: "personal",
  id: crypto.randomUUID(),
  merchant: "Fixture",
  orderId: `order-${i}`,
  trackingId: null,
  carrier: "generic",
  direction: i === 3 ? "outbound_return" : "inbound",
  originalId: null,
  expectedDate: i === 0 ? at.slice(0, 10) : null,
  deadline: null,
  postagePaid: null,
  expectedRefund: null,
  currency: null,
  createdAt: at,
  updatedAt: at,
  closedAt: null,
  events: [{ id: crypto.randomUUID(), at, source: "email_manual", status: "ordered" }],
}));

await test("17 identical cutover rows across UTC midnight", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
  const store = destination((rows) => {
    Object.defineProperty(rows.at(-1), "closedAt", {
      enumerable: true,
      get() {
        t.mock.timers.tick(1000);
        return null;
      },
    });
  });
  assert.equal(await initialLoad(store, source), 4);
  assert.equal(new Date().getUTCDate(), 2);
});

await Promise.all(
  Array.from(Object.entries(drift), async ([name, change]) => {
    await test(`17 reject ${name}`, async () => {
      await assert.rejects(initialLoad(destination(change), source), /Verify destination/u);
    });
  }),
);

const get = mailbox(1000);
const url = "https://mail.example.invalid/";
const group = ["orders", "dispatch", "home", "returns", "market", "post"]
  .map((s) => `from:${s}@example.invalid`)
  .join(" ");
const q = `after:1 before:1000 {${group}}`;
const list = async (query, extra = "") => {
  assert.ok(typeof query === "string");
  return await get(`${url}?q=${encodeURIComponent(query)}${extra}`);
};
await test("71 exact bounded sender query", async () => {
  await inSequence(
    [
      group,
      q.replace("after:1", "after:1001"),
      q.replace("{", "{-"),
      q.replace("}", ".extra}"),
      q.replace("}", " from:other@example.invalid}"),
      q.replace("}", " from:orders@example.invalid}"),
      `${q} from:other@example.invalid`,
    ],
    async (bad) => {
      await assert.rejects(list(bad), /Invalid scope/u);
    },
  );
  await assert.rejects(list(q, "&q=x"), /Invalid scope/u);
});
await test("72 only the advertised cursor advances the page", async () => {
  const page = await list(q);
  assert.equal(page.nextPageToken, "older");
  assert.equal(page.messages.length, 4);
  const listResult = await list(q, "&pageToken=older");
  assert.equal(listResult.messages.length, 3);
  await inSequence(["", "wrong", "older&pageToken=older"], async (token) => {
    await assert.rejects(list(q, `&pageToken=${token}`));
  });
});
await test("73 canonical fixture IDs", async () => {
  await inSequence(["demo", "xxxx0", "demo00", "demo7", "demo+1", "demo1e0"], async (id) => {
    await assert.rejects(get(url + id));
  });
  const getResult = await get(`${url}demo0`);
  assert.equal(getResult.id, "demo0");
});

const failure = { _tag: "StorageFailure" };
const [parcel] = project(source);
assert.ok(parcel);
const original = JSON.stringify(parcel);
await Promise.all(
  Array.from(
    [
      "{",
      '{"rows":{}}',
      `{"rows":[${original},]}`,
      `{"rows":[${original.slice(0, -1)},"id":"different"}]}`,
      ...[null, "bad", 1, [], {}, { ...parcel, events: [] }].map((item) =>
        JSON.stringify({ rows: [item] }),
      ),
    ],
    async (body) => {
      await test(`76 damaged timeline ${body.slice(0, 20)}`, async (t) => {
        const { db, DB } = database(t);
        db.prepare("INSERT INTO ledger VALUES (?,1,?)").run("bad", body);
        await assert.rejects(new Store({ DB }, "bad").parcel(parcel.id), failure);
        assert.equal(await new Store({ DB }, "absent").parcel(parcel.id), undefined);
      });
    },
  ),
);

await test("77 absent tenant, valid ledger, tenant isolation and demo replay", async (t) => {
  const env = database(t);
  const home = new Store(env, "home");
  const loadResult = await home.load();
  assert.equal(loadResult.version, 0);
  await runDemo(env, 100_000);
  await runDemo(env, 100_000);
  const { book } = await new Store(env, sandbox).load();
  assert.equal(book.rows.length, 2);
  assert.equal(book.rows.find((p) => p.merchant === "IKEA").events.length, 3);
  assert.equal(Object.keys(book.state.candidates).length, 1);
  const loadResult2 = await home.load();
  assert.equal(loadResult2.version, 0);
  assert.equal(await home.parcel(book.rows[0].id), undefined);
  assert.equal(await initialLoad(home, source), 4);
  const loadResult3 = await home.load();
  assert.deepEqual(await home.parcel(parcel.id), present(loadResult3.book).parcels[0]);
});

const valid = { rows: [parcel], state: { seen: {}, review: {} }, dismissed: [], outbox: [] };
await Promise.all(
  Array.from(
    [
      { through: 99_999.5 },
      { end: 99_999.5 },
      { through: 100_000, end: 1 },
      { through: 100_000, end: 78_400 },
      { end: 100_001 },
      { through: 121_600 },
    ],
    async (cursor) => {
      await test(`77 reject invalid window ${JSON.stringify(cursor)} before freezing`, async (t) => {
        const { db, DB } = database(t);
        const store = new Store({ DB }, "home");
        const body = JSON.stringify({ ...valid, state: { ...valid.state, ...cursor } });
        db.prepare("INSERT INTO ledger VALUES ('home',1,?)").run(body);
        const rules = new Map([["orders@example.invalid", "IKEA"]]);
        const checkRejected = async () => {
          await assert.rejects(store.reconcile(get, rules, 100_000), failure);
          const row = db.prepare("SELECT body, version FROM ledger").get();
          assert.deepEqual({ ...row }, { body, version: 1 });
        };
        await checkRejected();
        await checkRejected();
      });
    },
  ),
);

await Promise.all(
  Array.from(
    Object.entries({
      truncated: "{",
      empty: {},
      rows: { rows: {} },
      event: { rows: [{ ...parcel, events: [{}] }] },
      state: { state: {} },
      seen: { state: { ...valid.state, seen: { k: false } } },
      review: { state: { ...valid.state, review: { k: {} } } },
      candidates: {
        state: { ...valid.state, candidates: { k: { name: "x", source: "unknown" } } },
      },
      cursor: { state: { ...valid.state, end: "x" } },
      dismissed: { dismissed: [1] },
      outbox: { outbox: [{}] },
    }),
    async ([name, value]) => {
      await test(`77 reject damaged ${name} without writes`, async (t) => {
        const { db, DB } = database(t);
        const store = new Store({ DB }, "home");
        const body =
          typeof value === "string"
            ? value
            : JSON.stringify(name === "empty" ? {} : { ...valid, ...value });
        db.prepare("INSERT INTO ledger VALUES ('home',1,?)").run(body);
        await assert.rejects(store.load(), failure);
        await assert.rejects(store.reconcile(get, new Map()), failure);
        if (typeof value !== "string") {
          await assert.rejects(store.save(z.json().parse(JSON.parse(body)), 1), failure);
        }
        assert.deepEqual(
          { ...db.prepare("SELECT body, version FROM ledger").get() },
          { body, version: 1 },
        );
      });
    },
  ),
);

await test("scheduled decisions follow committed rows and survive a rejected capture", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
  const { scheduledDemo } = await import("./sandbox.ts");
  const env = database(t);
  const events = [];
  const sink = async (entry) => {
    events.push(entry);
    await Promise.reject(new Error("offline"));
  };
  await scheduledDemo(env, sink);
  const store = new Store(env, sandbox);
  const first = await store.load();
  await scheduledDemo(env, sink);
  const replay = await store.load();
  assert.deepEqual(replay.book.rows, first.book.rows);
  assert.deepEqual(replay.book.outbox, first.book.outbox);
  assert.deepEqual(
    z
      .array(z.object({ decision: z.string() }))
      .parse(events)
      .map((e) => e.decision),
    ["applied_with_review", "noop"],
  );
  assert.equal(JSON.stringify(events).includes("DEMO"), false);
});

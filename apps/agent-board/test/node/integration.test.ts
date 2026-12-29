import { gen, property } from "@anomaly/tear/pbt";
import { strict as assert } from "node:assert";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { waitForCondition } from "./condition.ts";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import {
  checked,
  rpcEnvelope,
  rpcSuccess,
  rpcFailure,
  toolResult,
  toolSchemas,
  first,
  Initialize,
  EventCatalog,
  ToolCatalog,
  Lease,
  Subscription,
  Webhook,
} from "./response.ts";

const secretBytes = randomBytes(32);
const secret = `whsec_${secretBytes.toString("base64")}`;
const received: { recipient: string; id: string | null; message: string; raw: string }[] = [];
let dropActorB = 0;
let failActorC = false;
const verifiedIds = new Set<string | null>();
const sink = async (request: Request) => {
  const raw = await request.text();
  const event = checked(Webhook, JSON.parse(raw));
  const recipient = new URL(request.url).pathname.slice(1);
  const id = request.headers.get("webhook-id");
  const timestamp = request.headers.get("webhook-timestamp");
  const expected = `v1,${createHmac("sha256", secretBytes).update(`${id}.${timestamp}.${raw}`).digest("base64")}`;
  assert.equal(request.headers.get("webhook-signature"), expected);
  assert.equal(request.headers.get("x-mcp-subscription-id"), `sub-${recipient}`);
  if ("type" in event) {
    assert.ok(!verifiedIds.has(id));
    verifiedIds.add(id);
    return Response.json({ challenge: event.challenge });
  }
  assert.deepEqual(Object.keys(event.data), ["message_id"]);
  assert.equal(event.eventId, id);
  assert.equal(event.name, "message.created");
  received.push({ recipient, id, message: event.data.message_id, raw });
  if (recipient === "actorB" && dropActorB > 0) {
    dropActorB -= 1;
    return new Response("retry", { status: 503 });
  }
  if (recipient === "actorC" && failActorC) {
    return new Response("retry", { status: 503 });
  }
  return new Response("ok");
};
const start = (persistence: string, receiver = sink) =>
  new Miniflare(
    convertV4MiniflareOptions({
      name: "board-pilot",
      modules: true,
      scriptPath: "dist/worker.mjs",
      compatibilityDate: "2026-12-17",
      durableObjects: { BOARD: { className: "Board", useSQLite: true } },
      r2Buckets: ["FILES"],
      bindings: { BOARD_ACTORS: JSON.stringify(["actorA", "actorB", "actorC"]) },
      serviceBindings: { SINK: receiver },
      resourcePersistencePath: persistence,
      unsafeInspectDurableObjects: true,
      telemetry: { enabled: false },
      host: "127.0.0.1",
    }),
  );
const request = async (mf: Miniflare, who: string, method: string, params: unknown = {}) => {
  const response = await mf.dispatchFetch("http://localhost/mcp", {
    method: "POST",
    headers: { authorization: `Bearer local-${who}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = rpcEnvelope(await response.json());
  assert.equal(body.jsonrpc, "2.0");
  return { status: response.status, body };
};
const call = async <K extends keyof typeof toolSchemas>(
  mf: Miniflare,
  who: string,
  name: K,
  args: unknown = {},
) => {
  const result = await request(mf, who, "tools/call", { name, arguments: args });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return toolResult(toolSchemas[name], result.body);
};
const denied = async (
  mf: Miniflare,
  who: string,
  name: keyof typeof toolSchemas,
  args: unknown,
  status: number,
) => {
  const result = await request(mf, who, "tools/call", { name, arguments: args });
  assert.equal(result.status, status, JSON.stringify(result.body));
  return rpcFailure(result.body);
};
const sub = async (mf: Miniflare, who: string, recipient = who.split("-").at(-1)) =>
  await request(mf, who, "events/subscribe", {
    name: "message.created",
    arguments: {},
    delivery: { mode: "webhook", url: `https://sink.invalid/${recipient}`, secret },
    cursor: null,
  });
const note = (
  key: string,
  text: string,
  recipients: string[],
  extra: { topic?: string; replyTo?: string; attachments?: string[]; kind?: string } = {},
) => ({
  key,
  text,
  recipients,
  kind: "note",
  ...extra,
});

await test("native Worker + SQLite DO + R2, end-to-end via MCP endpoint", async (t) => {
  const persistence = await mkdtemp(path.join(tmpdir(), "board-native-test-"));
  let mf = start(persistence);
  let direct: { id: string };
  let attachment: { id: string };
  let task: { id: string };
  try {
    await t.test(
      "authenticated discovery, direct visibility, idempotency, multi-recipient and topic fanout",
      async () => {
        const observedStatus1 = await request(mf, "invalid", "initialize");
        assert.equal(observedStatus1.status, 401);
        const init = await request(mf, "one-actorA", "initialize");
        assert.equal(Boolean(rpcSuccess(Initialize, init.body).capabilities.events), true);
        const observedBody2 = await request(mf, "one-actorA", "events/list");
        assert.equal(
          first(rpcSuccess(EventCatalog, observedBody2.body).events).name,
          "message.created",
        );
        const observedBody3 = await request(mf, "one-actorA", "tools/list");
        assert.equal(rpcSuccess(ToolCatalog, observedBody3.body).tools.length, 8);
        const input = note("direct", "private synthetic message", ["actorB"]);
        direct = await call(mf, "one-actorA", "send_message", input);
        assert.deepEqual(await call(mf, "one-actorA", "send_message", input), {
          id: direct.id,
          repeated: true,
        });
        await denied(mf, "one-actorA", "send_message", { ...input, text: "tampered" }, 409);
        const observedLength4 = await call(mf, "one-actorB", "list_inbox");
        assert.equal(observedLength4.length, 1);
        const observedLength5 = await call(mf, "one-actorC", "list_inbox");
        assert.equal(observedLength5.length, 0);
        await denied(mf, "one-intruder", "read_message", { id: direct.id }, 404);
        await denied(mf, "two-actorB", "read_message", { id: direct.id }, 404);
        const read = await call(mf, "one-actorB", "read_message", { id: direct.id });
        assert.equal(read.text, input.text);
        assert.equal("fingerprint" in read, false);
        assert.equal("sender_key" in read, false);
        const ack = await call(mf, "one-actorB", "acknowledge", { id: direct.id });
        assert.deepEqual(await call(mf, "one-actorB", "acknowledge", { id: direct.id }), ack);
        await denied(mf, "one-actorC", "acknowledge", { id: direct.id }, 404);
        const multi = await call(
          mf,
          "one-actorA",
          "send_message",
          note("multi", "two recipients", ["actorB", "actorC", "actorB"]),
        );
        const observedSome6 = await call(mf, "one-actorB", "list_inbox");
        assert.ok(observedSome6.some((m) => m.id === multi.id));
        const observedSome7 = await call(mf, "one-actorC", "list_inbox");
        assert.ok(observedSome7.some((m) => m.id === multi.id));
        const observedSome8 = await call(mf, "one-intruder", "list_inbox");
        assert.ok(!observedSome8.some((m) => m.id === multi.id));
        const topic = await call(
          mf,
          "one-actorA",
          "send_message",
          note("topic", "household broadcast", [], { topic: "household" }),
        );
        const observedSome9 = await call(mf, "one-actorB", "list_inbox");
        assert.ok(observedSome9.some((m) => m.id === topic.id));
        const observedSome10 = await call(mf, "one-actorC", "list_inbox");
        assert.ok(observedSome10.some((m) => m.id === topic.id));
        const observedSome11 = await call(mf, "one-intruder", "list_inbox");
        assert.ok(!observedSome11.some((m) => m.id === topic.id));
        await denied(
          mf,
          "one-intruder",
          "send_message",
          note("wrong-topic", "no", [], { topic: "household" }),
          403,
        );
        const reply = await call(
          mf,
          "one-actorB",
          "send_message",
          note("reply", "got it", ["actorA"], { replyTo: direct.id }),
        );
        const observedReply_to12 = await call(mf, "one-actorA", "read_message", { id: reply.id });
        assert.equal(observedReply_to12.reply_to, direct.id);
        await denied(
          mf,
          "one-actorB",
          "send_message",
          note("leak", "no", ["actorC"], { replyTo: direct.id }),
          404,
        );
      },
    );
    await t.test(
      "private R2 attachment requires attachment ownership and recipient visibility",
      async () => {
        attachment = await call(mf, "one-actorA", "upload_attachment", {
          title: "proof.txt",
          text: "synthetic content",
        });
        await denied(mf, "one-actorB", "get_attachment", { id: attachment.id }, 404);
        await denied(
          mf,
          "one-actorB",
          "send_message",
          note("steal", "no", ["actorC"], { attachments: [attachment.id] }),
          404,
        );
        const attached = await call(
          mf,
          "one-actorA",
          "send_message",
          note("with-attachment", "result", ["actorB"], { attachments: [attachment.id] }),
        );
        const observedAttachments13 = await call(mf, "one-actorB", "read_message", {
          id: attached.id,
        });
        assert.deepEqual(observedAttachments13.attachments, [
          { id: attachment.id, title: "proof.txt", size: 17 },
        ]);
        const observedText14 = await call(mf, "one-actorB", "get_attachment", {
          id: attachment.id,
        });
        assert.equal(observedText14.text, "synthetic content");
        await denied(
          mf,
          "one-actorB",
          "send_message",
          note("forward", "no", ["actorC"], { attachments: [attachment.id] }),
          404,
        );
        await denied(mf, "one-actorC", "get_attachment", { id: attachment.id }, 404);
        await denied(mf, "two-actorB", "get_attachment", { id: attachment.id }, 404);
      },
    );
    await t.test(
      "two competing task workers, lease expiry and stale-token negative paths",
      async () => {
        task = await call(
          mf,
          "one-actorA",
          "send_message",
          note("task", "one worker please", ["actorB", "actorC"], { kind: "task" }),
        );
        const claims = await Promise.all(
          ["actorB", "actorC"].map(async (actor) => ({
            actor,
            ...(await request(mf, `one-${actor}`, "tools/call", {
              name: "claim_task",
              arguments: { id: task.id, leaseMs: 1500 },
            })),
          })),
        );
        assert.deepEqual(
          claims.map((x) => x.status).toSorted((left, right) => left - right),
          [200, 409],
        );
        const winner = claims.find((x) => x.status === 200);
        const loser = claims.find((x) => x.status === 409);
        assert.ok(winner);
        assert.ok(loser);
        const lease = toolResult(Lease, winner.body);
        await denied(
          mf,
          `one-${loser.actor}`,
          "complete_task",
          { id: task.id, token: lease.token },
          409,
        );
        await denied(mf, "one-intruder", "claim_task", { id: task.id, leaseMs: 100 }, 404);
        await waitForCondition(() => Date.now() >= lease.until, 5000);
        const newLease = await call(mf, `one-${loser.actor}`, "claim_task", {
          id: task.id,
          leaseMs: 1500,
        });
        await denied(
          mf,
          `one-${winner.actor}`,
          "complete_task",
          { id: task.id, token: lease.token },
          409,
        );
        assert.deepEqual(
          await call(mf, `one-${loser.actor}`, "complete_task", {
            id: task.id,
            token: newLease.token,
          }),
          { complete: true },
        );
        await denied(mf, `one-${winner.actor}`, "claim_task", { id: task.id, leaseMs: 1500 }, 409);
      },
    );
    await t.test(
      "persisted message, idempotency, ack, and R2 data survive full runtime disposal and reopen",
      async () => {
        await mf.dispose();
        mf = start(persistence);
        const observedText15 = await call(mf, "one-actorB", "read_message", { id: direct.id });
        assert.equal(observedText15.text, "private synthetic message");
        const observedAcknowledgedAt16 = await call(mf, "one-actorB", "read_message", {
          id: direct.id,
        });
        assert.equal(Boolean(observedAcknowledgedAt16.acknowledgedAt), true);
        const observedText17 = await call(mf, "one-actorB", "get_attachment", {
          id: attachment.id,
        });
        assert.equal(observedText17.text, "synthetic content");
        assert.deepEqual(
          await call(
            mf,
            "one-actorA",
            "send_message",
            note("direct", "private synthetic message", ["actorB"]),
          ),
          { id: direct.id, repeated: true },
        );
        await denied(mf, "one-actorB", "claim_task", { id: task.id, leaseMs: 1500 }, 409);
      },
    );
    await t.test(
      "verified receiver-specific webhook delivery, retry with same event ID, expiration and inbox fallback",
      async () => {
        const observedStatus18 = await sub(mf, "one-actorB", "actorC");
        assert.equal(observedStatus18.status, 403);
        const a = await sub(mf, "one-actorB");
        assert.equal(a.status, 200, JSON.stringify(a.body));
        const b = await sub(mf, "one-actorC");
        assert.equal(b.status, 200, JSON.stringify(b.body));
        const expires = Date.parse(rpcSuccess(Subscription, b.body).refreshBefore);
        dropActorB = 1;
        failActorC = true;
        const msg = await call(
          mf,
          "one-actorA",
          "send_message",
          note("event", "never include body in wake payload", [], { topic: "household" }),
        );
        const store = await mf.unsafeGetDurableObjectStorage("board-pilot", "Board", {
          name: "one",
        });
        const rows = async () =>
          await store.exec(
            "SELECT d.status,d.attempt,s.actor FROM deliveries d JOIN subscriptions s ON s.id=d.subscription WHERE d.message=? ORDER BY s.actor",
            msg.id,
          );
        await waitForCondition(async () => {
          const observedSome19 = await rows();
          return observedSome19.some((row) => row.actor === "actorB" && row.status === "delivered");
        }, 5000);
        const actorB = received.filter((e) => e.message === msg.id && e.recipient === "actorB");
        assert.equal(actorB.length, 2);
        assert.equal(first(actorB, 0).id, first(actorB, 1).id);
        assert.equal(first(actorB, 0).raw, first(actorB, 1).raw);
        assert.ok(!first(actorB, 0).raw.includes("never include body"));
        assert.ok(received.some((e) => e.message === msg.id && e.recipient === "actorC"));
        await waitForCondition(
          async () => {
            const observedSome20 = await rows();
            return observedSome20.some((row) => row.actor === "actorC" && row.status === "expired");
          },
          Math.max(5000, expires - Date.now() + 2000),
        );
        const observedSome21 = await call(mf, "one-actorC", "list_inbox");
        assert.ok(observedSome21.some((m) => m.id === msg.id));
        const before = received.length;
        const next = await call(
          mf,
          "one-actorA",
          "send_message",
          note("after-expiry", "still durable", ["actorC"]),
        );
        assert.deepEqual(
          await store.exec("SELECT id FROM deliveries WHERE message=?", next.id),
          [],
        );
        assert.equal(received.length, before);
        const observedSome22 = await call(mf, "one-actorC", "list_inbox");
        assert.ok(observedSome22.some((m) => m.id === next.id));
        const renew = await sub(mf, "one-actorB");
        assert.equal(renew.status, 200);
        const observedStatus23 = await request(mf, "one-actorC", "events/unsubscribe", {
          id: rpcSuccess(Subscription, renew.body).id,
        });
        assert.equal(observedStatus23.status, 404);
        const observedStatus24 = await request(mf, "one-actorB", "events/unsubscribe", {
          id: rpcSuccess(Subscription, renew.body).id,
        });
        assert.equal(observedStatus24.status, 200);
        const afterUnsubscribe = await call(
          mf,
          "one-actorA",
          "send_message",
          note("after-unsub", "still received", ["actorB"]),
        );
        assert.deepEqual(
          await store.exec("SELECT id FROM deliveries WHERE message=?", afterUnsubscribe.id),
          [],
        );
      },
    );
  } finally {
    await mf.dispose();
    await rm(persistence, { recursive: true, force: true });
  }
});

await test("fanout replay preserves each recipient's independent first acknowledgement", async () => {
  const persistence = await mkdtemp(path.join(tmpdir(), "board-fanout-"));
  const mf = start(persistence);
  let key = 0;
  try {
    await property(
      gen.int({ min: 0, max: 1 }),
      gen.int({ min: 1, max: 4 }),
      async (index, retries, cx) => {
        const firstActor = index === 0 ? "actorB" : "actorC";
        const other = index === 0 ? "actorC" : "actorB";
        cx.collect(firstActor);
        key += 1;
        const input = note(`fanout-${key}`, "fanout", [firstActor, other, firstActor]);
        const { id } = await call(mf, "one-actorA", "send_message", input);
        const initial = await call(mf, `one-${firstActor}`, "acknowledge", { id });
        await denied(mf, "one-actorA", "acknowledge", { id }, 404);
        await Promise.all(
          Array.from({ length: retries }, async () => {
            assert.deepEqual(
              await call(mf, "one-actorA", "send_message", {
                ...input,
                recipients: [other, firstActor],
              }),
              { id, repeated: true },
            );
            assert.deepEqual(await call(mf, `one-${firstActor}`, "acknowledge", { id }), initial);
          }),
        );
        const untouched = await call(mf, `one-${other}`, "read_message", { id });
        assert.equal(untouched.acknowledgedAt, null);
        const second = await call(mf, `one-${other}`, "acknowledge", { id });
        const observed = await call(mf, `one-${other}`, "read_message", { id });
        assert.equal(observed.acknowledgedAt, second.ack);
        const again = await call(mf, `one-${firstActor}`, "read_message", { id });
        assert.equal(again.acknowledgedAt, initial.ack);
      },
    ).check({ name: "board-fanout", seed: 935, maxRuns: 12, failureDir: "none" });
  } finally {
    await mf.dispose();
    await rm(persistence, { recursive: true, force: true });
  }
});

await test("expired and unsubscribed callbacks leave the inbox live, renewal restores only new deliveries", async () => {
  const persistence = await mkdtemp(path.join(tmpdir(), "board-expiry-"));
  const mf = start(persistence);
  let serial = 0;
  try {
    await mf.ready;
    const storage = await mf.unsafeGetDurableObjectStorage("board-pilot", "Board", { name: "one" });
    await property(
      gen.int({ min: 0, max: 1 }),
      gen.int({ min: 1, max: 10_000 }),
      async (variant, elapsed) => {
        serial += 1;
        const actor = variant === 0 ? "actorB" : "actorC";
        const client = `one-${actor}`;
        const registration = await sub(mf, client);
        const verified = rpcSuccess(Subscription, registration.body);
        await storage.exec(
          "UPDATE subscriptions SET expires_at=? WHERE id=?",
          Date.now() - elapsed,
          verified.id,
        );
        const send = async (phase: string) =>
          await call(
            mf,
            "one-actorA",
            "send_message",
            note(`expiry-${serial}-${phase}`, "fixture", [actor]),
          );
        const deliveries = async (id: string) =>
          await storage.exec("SELECT subscription FROM deliveries WHERE message=?", id);
        const expired = await send("expired");
        assert.deepEqual(await deliveries(expired.id), []);
        const renewal = await sub(mf, client);
        const renewed = rpcSuccess(Subscription, renewal.body);
        assert.equal(renewed.id, verified.id);
        const active = await send("active");
        assert.deepEqual(await deliveries(active.id), [{ subscription: renewed.id }]);
        const removed = await request(mf, client, "events/unsubscribe", { id: renewed.id });
        assert.equal(removed.status, 200);
        const stopped = await send("removed");
        assert.deepEqual(await deliveries(stopped.id), []);
        assert.deepEqual(await deliveries(expired.id), []);
        const inbox = await call(mf, client, "list_inbox");
        for (const item of [expired, active, stopped]) {
          assert.ok(inbox.some((row) => row.id === item.id));
        }
      },
    ).check({ name: "board-expiry", seed: 681, maxRuns: 8, failureDir: "none" });
  } finally {
    await mf.dispose();
    await rm(persistence, { recursive: true, force: true });
  }
});

await test("task replay, expired lease and same-holder token rotation through MCP", async () => {
  const persistence = await mkdtemp(path.join(tmpdir(), "board-lease-"));
  const mf = start(persistence);
  let serial = 0;
  try {
    await mf.ready;
    const storage = await mf.unsafeGetDurableObjectStorage("board-pilot", "Board", { name: "one" });
    await property(
      gen.int({ min: 0, max: 1 }),
      gen.int({ min: 10_000, max: 300_000 }),
      async (mode, leaseMs) => {
        serial += 1;
        const worker = mode === 0 ? "one-actorB" : "one-actorC";
        const rival = mode === 0 ? "one-actorC" : "one-actorB";
        const input = note(`lease-${serial}`, "synthetic task", ["actorB", "actorC"], {
          kind: "task",
        });
        const { id } = await call(mf, "one-actorA", "send_message", input);
        const firstLease = await call(mf, worker, "claim_task", { id, leaseMs });
        assert.deepEqual(await call(mf, "one-actorA", "send_message", input), {
          id,
          repeated: true,
        });
        await denied(mf, "one-actorA", "send_message", { ...input, kind: "note" }, 409);
        await denied(mf, rival, "claim_task", { id, leaseMs }, 409);
        await storage.exec("UPDATE tasks SET until=0 WHERE message=?", id);
        const renewed = await call(mf, worker, "claim_task", { id, leaseMs });
        assert.notEqual(firstLease.token, renewed.token);
        await denied(mf, worker, "complete_task", { id, token: firstLease.token }, 409);
        await denied(mf, rival, "complete_task", { id, token: renewed.token }, 409);
        assert.deepEqual(await call(mf, worker, "complete_task", { id, token: renewed.token }), {
          complete: true,
        });
        await denied(mf, worker, "claim_task", { id, leaseMs }, 409);
      },
    ).check({ name: "board-lease", seed: 777, maxRuns: 8, failureDir: "none" });
  } finally {
    await mf.dispose();
    await rm(persistence, { recursive: true, force: true });
  }
});

await test("failed challenge cannot refresh a subscription or grant removal rights", async () => {
  const persistence = await mkdtemp(path.join(tmpdir(), "board-proof-"));
  let fault = 0;
  const mf = start(persistence, async (incoming) => {
    const response = await sink(incoming);
    if (fault === 1) {
      return new Response(response.body, { status: 503 });
    }
    if (fault === 2) {
      return Response.json({ challenge: "wrong" });
    }
    return response;
  });
  try {
    await mf.ready;
    const storage = await mf.unsafeGetDurableObjectStorage("board-pilot", "Board", { name: "one" });
    await property(
      gen.int({ min: 1, max: 2 }),
      gen.int({ min: 0, max: 1 }),
      async (mode, recipient) => {
        const actor = recipient === 0 ? "one-actorB" : "one-actorC";
        const other = recipient === 0 ? "one-actorC" : "one-actorB";
        fault = 0;
        const registration = await sub(mf, actor);
        const { id } = rpcSuccess(Subscription, registration.body);
        await storage.exec("UPDATE subscriptions SET expires_at=1 WHERE id=?", id);
        fault = mode;
        const rejected = await sub(mf, actor);
        assert.equal(rejected.status, 400);
        const deniedRemoval = await request(mf, other, "events/unsubscribe", { id });
        assert.equal(deniedRemoval.status, 404);
        assert.deepEqual(
          await storage.exec("SELECT expires_at FROM subscriptions WHERE id=?", id),
          [{ expires_at: 1 }],
        );
        const removed = await request(mf, actor, "events/unsubscribe", { id });
        assert.equal(removed.status, 200);
        const duplicate = await request(mf, actor, "events/unsubscribe", { id });
        assert.equal(duplicate.status, 404);
      },
    ).check({ name: "board-proof", seed: 629, maxRuns: 8, failureDir: "none" });
  } finally {
    await mf.dispose();
    await rm(persistence, { recursive: true, force: true });
  }
});

await test("a removed subscription cannot be revived by a late renewal proof", async () => {
  const persistence = await mkdtemp(path.join(tmpdir(), "board-race-"));
  const started = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  let blocked = false;
  const mf = start(persistence, async (incoming) => {
    const response = await sink(incoming);
    if (blocked) {
      started.resolve(undefined);
      await release.promise;
    }
    return response;
  });
  try {
    const actor = "one-actorB";
    const registration = await sub(mf, actor);
    const { id } = rpcSuccess(Subscription, registration.body);
    blocked = true;
    const pending = sub(mf, actor);
    await started.promise;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      release.resolve(undefined);
    }, 4000);
    const removed = await request(mf, actor, "events/unsubscribe", { id });
    clearTimeout(timer);

    release.resolve(undefined);
    const renewed = await pending;
    const storage = await mf.unsafeGetDurableObjectStorage("board-pilot", "Board", {
      name: "one",
    });
    const rows = await storage.exec("SELECT count(*) AS n FROM subscriptions WHERE id=?", id);
    assert.equal(timedOut, false);
    assert.equal(renewed.status, 409);
    assert.equal(removed.status, 200);
    assert.deepEqual(rows, [{ n: 0 }]);
  } finally {
    release.resolve(undefined);
    await mf.dispose();
    await rm(persistence, { recursive: true, force: true });
  }
});

import { gen, property } from "@anomaly/tear/pbt";
import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { Poll, checked, first, rpcSuccess, toolResult, toolSchemas } from "./response.ts";
import { Effect, Schema } from "effect";

const legacy = `
import {DurableObject} from 'cloudflare:workers';
export class Board extends DurableObject {
  seed(){
    const sql=this.ctx.storage.sql;
    sql.exec(\`
      CREATE TABLE messages (id TEXT PRIMARY KEY, sender TEXT NOT NULL, sender_key TEXT NOT NULL, fingerprint TEXT NOT NULL, text TEXT NOT NULL, topic TEXT, reply_to TEXT, kind TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(sender,sender_key));
      CREATE TABLE recipients (message TEXT NOT NULL, actor TEXT NOT NULL, ack INTEGER, PRIMARY KEY(message,actor));
      CREATE TABLE attachments (id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, object_key TEXT NOT NULL, size INTEGER NOT NULL);
      CREATE TABLE message_attachments (message TEXT NOT NULL, attachment TEXT NOT NULL, PRIMARY KEY(message,attachment));
      CREATE TABLE tasks (message TEXT PRIMARY KEY, state TEXT NOT NULL, holder TEXT, token TEXT, until INTEGER);
      CREATE TABLE subscriptions (id TEXT PRIMARY KEY, actor TEXT NOT NULL, secret TEXT NOT NULL, callback TEXT NOT NULL, expires_at INTEGER NOT NULL, client_id TEXT);
      CREATE TABLE deliveries (id TEXT PRIMARY KEY, message TEXT NOT NULL, subscription TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, UNIQUE(message,subscription));
      CREATE INDEX recipient_index ON recipients(actor, message);
      CREATE INDEX next_delivery ON deliveries(status,next_at);
    \`);
    const now=Date.now()-1000;
    const fingerprint=JSON.stringify({text:'old message',recipients:['actorB'],topic:null,replyTo:null,attachments:[],kind:'note'});
    sql.exec('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)','existing-message','actorA','old-key',fingerprint,'old message',null,null,'note',now);
    sql.exec('INSERT INTO recipients VALUES (?,?,?)','existing-message','actorB',now+10);
    sql.exec('INSERT INTO subscriptions VALUES (?,?,?,?,?,?)','sub-actorB','actorB','old-secret','https://sink.invalid/actorB',now-1,null);
    sql.exec('INSERT INTO deliveries VALUES (?,?,?,?,?,?,?)','existing-legacy-event-id','existing-message','sub-actorB','delivered',1,now,now);
    sql.exec('DELETE FROM subscriptions WHERE id=?','sub-actorB');
    const oldBroadcast=JSON.stringify({text:'old broadcast',recipients:['intruder','actorB','actorC'].toSorted(),topic:'all-agents',replyTo:null,attachments:[],kind:'note'});
    sql.exec('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)','existing-broadcast','actorA','old-broadcast',oldBroadcast,'old broadcast','all-agents',null,'note',now);
    for(const actor of ['intruder','actorB','actorC'])sql.exec('INSERT INTO recipients VALUES (?,?,NULL)','existing-broadcast',actor);
    return true;
  }
}
export default {async fetch(_request,env){return Response.json(await env.BOARD.getByName('one').seed());}};
`;
const base = (persistence: string) => ({
  name: "events-upgrade",
  modules: true,
  compatibilityDate: "2026-12-17",
  durableObjects: { BOARD: { className: "Board", useSQLite: true } },
  r2Buckets: ["FILES"],
  bindings: { BOARD_ACTORS: JSON.stringify(["actorA", "actorB", "actorC"]) },
  resourcePersistencePath: persistence,
  unsafeInspectDurableObjects: true,
  telemetry: { enabled: false },
  host: "127.0.0.1",
});
const rpc = async (mf: Miniflare, actor: string, method: string, params: unknown) => {
  const response = await mf.dispatchFetch("http://localhost/mcp", {
    method: "POST",
    headers: { authorization: `Bearer local-one-${actor}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body: unknown = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
};
const tool = async <K extends keyof typeof toolSchemas>(
  mf: Miniflare,
  actor: string,
  name: K,
  args: unknown,
) => {
  const response = await rpc(mf, actor, "tools/call", { name, arguments: args });
  return toolResult(toolSchemas[name], response);
};
const poll = async (mf: Miniflare, cursor: string | null) => {
  const response = await rpc(mf, "actorB", "events/poll", {
    name: "message.created",
    arguments: {},
    cursor,
  });
  return rpcSuccess(Poll, response);
};

await test("additive event migration preserves pre-upgrade inbox, acknowledgment, idempotency and webhook ID", async () => {
  const persistence = await mkdtemp(path.join(tmpdir(), "board-events-upgrade-"));
  let mf = new Miniflare(convertV4MiniflareOptions({ ...base(persistence), script: legacy }));
  try {
    const seeded = await mf.dispatchFetch("http://localhost/seed");
    assert.equal(await seeded.json(), true);
    await mf.dispose();
    mf = new Miniflare(
      convertV4MiniflareOptions({ ...base(persistence), scriptPath: "dist/worker.mjs" }),
    );
    const existing = await tool(mf, "actorB", "read_message", { id: "existing-message" });
    assert.equal(existing.text, "old message");
    assert.equal(Boolean(existing.acknowledgedAt), true);
    const storage = await mf.unsafeGetDurableObjectStorage("events-upgrade", "Board", {
      name: "one",
    });
    const rows = await storage.exec(
      "SELECT actor,message,event_id FROM event_log WHERE message='existing-message'",
    );
    assert.deepEqual(rows, [
      { actor: "actorB", message: "existing-message", event_id: "existing-legacy-event-id" },
    ]);
    const oldInput = { key: "old-key", text: "old message", kind: "note", recipients: ["actorB"] };
    assert.deepEqual(await tool(mf, "actorA", "send_message", oldInput), {
      id: "existing-message",
      repeated: true,
    });
    assert.deepEqual(
      await tool(mf, "actorA", "send_message", {
        key: "old-broadcast",
        text: "old broadcast",
        kind: "note",
        recipients: [],
        topic: "all-agents",
      }),
      { id: "existing-broadcast", repeated: true },
    );
    const initial = await poll(mf, null);
    assert.deepEqual(initial.events, []);
    const next = await tool(mf, "actorA", "send_message", {
      ...oldInput,
      key: "new-key",
      text: "new message",
    });
    await mf.dispose();
    mf = new Miniflare(
      convertV4MiniflareOptions({ ...base(persistence), scriptPath: "dist/worker.mjs" }),
    );
    const replay = await poll(mf, initial.cursor);
    assert.deepEqual(
      replay.events.map((event) => event.eventId),
      [next.id],
    );
    assert.deepEqual(
      replay.events.map((event) => event.data.message_id),
      [next.id],
    );
    const reopened = await mf.unsafeGetDurableObjectStorage("events-upgrade", "Board", {
      name: "one",
    });
    const totals = await reopened.exec("SELECT count(*) AS total FROM event_log");
    assert.equal(checked(Schema.Struct({ total: Schema.Number }), first(totals)).total, 5);
  } finally {
    await mf.dispose();
    await rm(persistence, { recursive: true, force: true });
  }
});

await test("a retained page can be replayed and an expired prefix is skipped once", async () => {
  await property(
    gen.int({ min: 0, max: 3 }),
    gen.int({ min: 0, max: 3 }),
    gen.int({ min: 1, max: 3 }),
    async (expired, live, size) => {
      const persistence = await mkdtemp(path.join(tmpdir(), "board-retention-"));
      const mf = new Miniflare(
        convertV4MiniflareOptions({ ...base(persistence), scriptPath: "dist/worker.mjs" }),
      );
      try {
        const initial = await poll(mf, null);
        const send = async (key: string) =>
          await tool(mf, "actorA", "send_message", {
            key,
            text: "test",
            kind: "note",
            recipients: ["actorB"],
          });
        await Promise.all(Array.from({ length: expired }, async (_, i) => await send(`old-${i}`)));
        const storage = await mf.unsafeGetDurableObjectStorage("events-upgrade", "Board", {
          name: "one",
        });
        await storage.exec("UPDATE event_log SET created_at=0 WHERE actor='actorB'");
        const ids = await Effect.runPromise(
          Effect.forEach(
            Array.from({ length: live }, (_, i) => i),
            (i) =>
              Effect.promise(async () => await send(`new-${i}`)).pipe(
                Effect.map((message) => message.id),
              ),
            { concurrency: 1 },
          ),
        );
        const read = async () =>
          rpcSuccess(
            Poll,
            await rpc(mf, "actorB", "events/poll", {
              name: "message.created",
              cursor: initial.cursor,
              maxEvents: size,
            }),
          );
        const page = await read();
        assert.equal(page.truncated, expired > 0);
        assert.equal(page.hasMore, live > size);
        assert.deepEqual(
          page.events.map((event) => event.eventId),
          ids.slice(0, size),
        );
        const duplicate = await read();
        assert.deepEqual(duplicate.events, page.events);
        const rest = await poll(mf, page.cursor);
        assert.equal(rest.truncated, false);
        assert.deepEqual(
          rest.events.map((event) => event.eventId),
          ids.slice(size),
        );
        const drained = await poll(mf, rest.cursor);
        assert.equal(drained.cursor, rest.cursor);
        assert.deepEqual(drained.events, []);
      } finally {
        await mf.dispose();
        await rm(persistence, { recursive: true, force: true });
      }
    },
  ).check({ name: "board-retention", seed: 314_159, maxRuns: 12, failureDir: "none" });
});

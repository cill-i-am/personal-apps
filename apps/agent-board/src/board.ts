import type { CallbackResult, ExpiryReason } from "@personal-apps/outcomes/http";
import { capturePreview } from "@personal-apps/outcomes/eu";
import { reportCallback, reportExpiry } from "./callback-outcome.ts";
import type {
  DurableObjectNamespace,
  R2Bucket,
  Fetcher,
  D1Database,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";
import { decideSubscription, verifyChallenge } from "./subscription.ts";
import { acknowledge, nextWakeup, verifiedUntil } from "./recipient.ts";
import { decideSend, decideTask } from "./message.ts";
import type { StoredTask, TaskCommand } from "./message.ts";
import { transition } from "./delivery.ts";
import type { Delivery } from "./delivery.ts";
import { Schema } from "effect";
import { FaultError, reject } from "./fault.ts";
import { readJson } from "./request.ts";
import { EventLedger, eventDefinition } from "./events.ts";
import { EventError } from "./event-error.ts";

import { actorRegistry } from "./actors.ts";

export type Actor = string;
const TopicSchema = Schema.Literals(["household", "all-agents"]);
const topics = ["household", "all-agents"] as const;
const Send = Schema.Struct({
  key: Schema.String,
  text: Schema.String,
  recipients: Schema.Array(Schema.String),
  topic: Schema.optional(TopicSchema),
  replyTo: Schema.optional(Schema.String),
  attachments: Schema.optional(Schema.Array(Schema.String)),
  kind: Schema.Literals(["note", "task"]),
});
const StringId = Schema.Struct({ id: Schema.String });
const Upload = Schema.Struct({ title: Schema.String, text: Schema.String });
const Claim = Schema.Struct({ id: Schema.String, leaseMs: Schema.Number });
const Complete = Schema.Struct({ id: Schema.String, token: Schema.String });
const Subscribe = Schema.Struct({
  name: Schema.Literal("message.created"),
  arguments: Schema.Struct({}),
  delivery: Schema.Struct({
    mode: Schema.Literal("webhook"),
    url: Schema.String,
    secret: Schema.String,
  }),
  cursor: Schema.optional(Schema.Null),
});
const ToolCall = Schema.Struct({ name: Schema.String, arguments: Schema.optional(Schema.Unknown) });
export const Rpc = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.Union([Schema.String, Schema.Number, Schema.Null]),
  method: Schema.String,
  params: Schema.optional(Schema.Unknown),
});
export interface Identity {
  actor: Actor;
  workspace: string;
  scopes?: readonly string[];
  clientId?: string;
  protocol?: "modern" | "legacy";
}
export interface BoardEnv {
  POSTHOG_PROJECT_KEY?: string;
  OUTCOME_MODE?: string;
  BOARD: DurableObjectNamespace<Board>;
  FILES: R2Bucket;
  SINK?: Fetcher;
  CALLBACKS?: string;
  AUTH_DB?: D1Database;
  BOARD_ACTORS: string;
}
export const decode = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, value: unknown) => {
  try {
    return Schema.decodeUnknownSync(schema)(value);
  } catch {
    return reject(400, "invalid parameters");
  }
};
const bounded = (value: string, limit: number) => {
  if (!value.length || value.length > limit) {
    reject(400, "invalid text length");
  }
};
const encoder = new TextEncoder();
const secretBytes = (secret: string) => {
  if (!secret.startsWith("whsec_")) {
    return reject(400, "invalid secret");
  }
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = Uint8Array.from(atob(secret.slice(6)), (character) => character.codePointAt(0) ?? 0);
  } catch {
    return reject(400, "invalid secret");
  }
  if (bytes.length < 24 || bytes.length > 64) {
    return reject(400, "invalid secret length");
  }
  return bytes;
};
const signedRequest = async (
  url: string,
  eventId: string,
  subscription: string,
  secret: string,
  body: unknown,
) => {
  const payload = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey(
    "raw",
    secretBytes(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`${eventId}.${timestamp}.${payload}`),
  );
  const signature = btoa(String.fromCodePoint(...new Uint8Array(bytes)));
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": eventId,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`,
      "X-MCP-Subscription-Id": subscription,
    },
    body: payload,
  });
};
interface MessageRow {
  [key: string]: SqlStorageValue;
  id: string;
  sender: string;
  text: string;
  topic: string | null;
  reply_to: string | null;
  kind: string;
  created_at: number;
}
interface SubscriptionRow {
  [key: string]: SqlStorageValue;
  id: string;
  actor: string;
  secret: string;
  callback: string;
  expires_at: number;
  client_id: string | null;
}
interface DeliveryRow {
  [key: string]: SqlStorageValue;
  id: string;
  event_id: string;
  message: string;
  subscription: string;
  attempt: number;
  next_at: number;
  created_at: number;
  secret: string;
  callback: string;
  actor: string;
  client_id: string | null;
}
interface AttachmentRow {
  [key: string]: SqlStorageValue;
  id: string;
  owner: string;
  title: string;
  object_key: string;
  size: number;
}
type TaskRow = StoredTask & Record<string, SqlStorageValue>;
export const toolCatalog = (recipientActors: readonly string[]) => [
  {
    name: "send_message",
    description: "Send a note or task to recipients or a topic",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
        text: { type: "string" },
        recipients: { type: "array", items: { type: "string", enum: recipientActors } },
        topic: { type: "string", enum: topics },
        replyTo: { type: "string" },
        attachments: { type: "array", items: { type: "string" } },
        kind: { type: "string", enum: ["note", "task"] },
      },
      required: ["key", "text", "recipients", "kind"],
    },
  },
  { name: "list_inbox", description: "Read only your inbox", inputSchema: { type: "object" } },
  ...["read_message", "acknowledge", "get_attachment"].map((name) => ({
    name,
    description: name,
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  })),
  {
    name: "upload_attachment",
    description: "Upload synthetic text attachment",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" }, text: { type: "string" } },
      required: ["title", "text"],
    },
  },
  {
    name: "claim_task",
    description: "Claim eligible task with exclusive expiring lease",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, leaseMs: { type: "number" } },
      required: ["id", "leaseMs"],
    },
  },
  {
    name: "complete_task",
    description: "Complete a task with its current lease token",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, token: { type: "string" } },
      required: ["id", "token"],
    },
  },
];
export class Board extends DurableObject<BoardEnv> {
  private readonly capture: ReturnType<typeof capturePreview>;
  private readonly events: EventLedger;
  constructor(ctx: ConstructorParameters<typeof DurableObject<BoardEnv>>[0], env: BoardEnv) {
    super(ctx, env);
    this.capture =
      env.OUTCOME_MODE === "operational"
        ? capturePreview("board", env.POSTHOG_PROJECT_KEY, ctx)
        : undefined;
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, sender TEXT NOT NULL, sender_key TEXT NOT NULL, fingerprint TEXT NOT NULL, text TEXT NOT NULL, topic TEXT, reply_to TEXT, kind TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(sender,sender_key));
      CREATE TABLE IF NOT EXISTS recipients (message TEXT NOT NULL, actor TEXT NOT NULL, ack INTEGER, PRIMARY KEY(message,actor));
      CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, object_key TEXT NOT NULL, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS message_attachments (message TEXT NOT NULL, attachment TEXT NOT NULL, PRIMARY KEY(message,attachment));
      CREATE TABLE IF NOT EXISTS tasks (message TEXT PRIMARY KEY, state TEXT NOT NULL, holder TEXT, token TEXT, until INTEGER);
      CREATE TABLE IF NOT EXISTS subscriptions (id TEXT PRIMARY KEY, actor TEXT NOT NULL, secret TEXT NOT NULL, callback TEXT NOT NULL, expires_at INTEGER NOT NULL, client_id TEXT);
      CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, message TEXT NOT NULL, subscription TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, UNIQUE(message,subscription));
      CREATE INDEX IF NOT EXISTS recipient_index ON recipients(actor, message);
      CREATE INDEX IF NOT EXISTS next_delivery ON deliveries(status,next_at);
    `);
    this.events = new EventLedger(ctx.storage);
  }
  private get sql() {
    return this.ctx.storage.sql;
  }
  private accessible(actor: Actor, id: string) {
    const [message] = this.sql
      .exec<MessageRow>(
        `SELECT m.id,m.sender,m.text,m.topic,m.reply_to,m.kind,m.created_at FROM messages m WHERE m.id=? AND (sender=? OR EXISTS (SELECT 1 FROM recipients r WHERE r.message=m.id AND r.actor=?))`,
        id,
        actor,
        actor,
      )
      .toArray();
    if (!message) {
      return reject(404, "message not found");
    }
    return message;
  }
  private acknowledge(actor: Actor, id: string) {
    const [recipient] = this.sql
      .exec<{ ack: number | null }>(
        "SELECT ack FROM recipients WHERE actor=? AND message=?",
        actor,
        id,
      )
      .toArray();
    const decision = acknowledge(recipient?.ack, Date.now());
    if (decision._tag === "Missing") {
      return reject(404, "not found");
    }
    if (decision._tag === "Repeated") {
      return { ack: decision.ack };
    }
    this.sql.exec(
      "UPDATE recipients SET ack=coalesce(ack,?) WHERE actor=? AND message=?",
      decision.ack,
      actor,
      id,
    );
    return this.sql
      .exec<{ ack: number }>("SELECT ack FROM recipients WHERE actor=? AND message=?", actor, id)
      .one();
  }
  private read(actor: Actor, id: string) {
    const message = this.accessible(actor, id);
    const [recipient] = this.sql
      .exec<{ ack: number | null }>(
        "SELECT ack FROM recipients WHERE message=? AND actor=?",
        id,
        actor,
      )
      .toArray();
    const files = this.sql
      .exec<{ id: string; title: string; size: number }>(
        "SELECT a.id,a.title,a.size FROM attachments a JOIN message_attachments ma ON ma.attachment=a.id WHERE ma.message=? ORDER BY a.id",
        id,
      )
      .toArray();
    return { ...message, acknowledgedAt: recipient?.ack ?? null, attachments: files };
  }
  private async send(actor: Actor, input: typeof Send.Type) {
    bounded(input.key, 100);
    bounded(input.text, 16_000);
    const registered = actorRegistry(this.env.BOARD_ACTORS);
    if (input.recipients.some((recipient) => !registered.includes(recipient))) {
      reject(400, "invalid recipient");
    }
    if (input.topic && !registered.includes(actor)) {
      reject(403, "not a member of topic");
    }
    const recipients = [...new Set([...input.recipients, ...(input.topic ? registered : [])])]
      .filter((recipient) => recipient !== actor)
      .toSorted();
    if (!recipients.length) {
      reject(400, "missing recipient");
    }
    if (input.recipients.length > registered.length + 1 || (input.attachments?.length ?? 0) > 8) {
      reject(400, "too many items");
    }
    const attachments = [...new Set(input.attachments)].toSorted();
    const messageFingerprint = {
      text: input.text,
      recipients,
      topic: input.topic ?? null,
      replyTo: input.replyTo ?? null,
      attachments,
      kind: input.kind,
    };
    const result = this.ctx.storage.transactionSync(() => {
      const [existing] = this.sql
        .exec<{ id: string; fingerprint: string }>(
          "SELECT id,fingerprint FROM messages WHERE sender=? AND sender_key=?",
          actor,
          input.key,
        )
        .toArray();
      const decision = decideSend(existing, messageFingerprint);
      if (decision._tag === "Conflict") {
        return reject(409, "idempotency key already used");
      }
      if (decision._tag === "Replay") {
        return { id: decision.id, repeated: true };
      }
      if (input.replyTo !== undefined) {
        this.accessible(actor, input.replyTo);
        for (const recipient of recipients) {
          this.accessible(recipient, input.replyTo);
        }
      }
      for (const attachment of attachments) {
        if (
          !this.sql
            .exec("SELECT id FROM attachments WHERE id=? AND owner=?", attachment, actor)
            .toArray()[0]
        ) {
          reject(404, "attachment not found");
        }
      }
      const id = crypto.randomUUID();
      const now = Date.now();
      this.sql.exec(
        "INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)",
        id,
        actor,
        input.key,
        decision.fingerprint,
        input.text,
        input.topic ?? null,
        input.replyTo ?? null,
        input.kind,
        now,
      );
      for (const recipient of recipients) {
        this.sql.exec("INSERT INTO recipients VALUES (?,?,NULL)", id, recipient);
        this.events.record(recipient, id, now);
        const subscriptions = this.sql
          .exec<SubscriptionRow>(
            "SELECT * FROM subscriptions WHERE actor=? AND expires_at>?",
            recipient,
            now,
          )
          .toArray();
        for (const sub of subscriptions) {
          this.sql.exec(
            "INSERT INTO deliveries VALUES (?,?,?,?,?,?,?)",
            crypto.randomUUID(),
            id,
            sub.id,
            "pending",
            0,
            now,
            now,
          );
        }
      }
      for (const file of attachments) {
        this.sql.exec("INSERT INTO message_attachments VALUES (?,?)", id, file);
      }
      if (input.kind === "task") {
        this.sql.exec("INSERT INTO tasks VALUES (?, ?, NULL, NULL, NULL)", id, "ready");
      }
      return { id, repeated: false };
    });
    await this.arm();
    return result;
  }
  private async upload(identity: Identity, input: typeof Upload.Type) {
    bounded(input.title, 120);
    bounded(input.text, 16_000);
    const id = crypto.randomUUID();
    const key = `${identity.workspace}/${id}`;
    const size = encoder.encode(input.text).length;
    await this.env.FILES.put(key, input.text);
    this.sql.exec(
      "INSERT INTO attachments VALUES (?,?,?,?,?)",
      id,
      identity.actor,
      input.title,
      key,
      size,
    );
    return { id, size };
  }
  private async getAttachment(actor: Actor, id: string) {
    const [file] = this.sql
      .exec<AttachmentRow>(
        `SELECT a.* FROM attachments a WHERE a.id=? AND (a.owner=? OR EXISTS (SELECT 1 FROM message_attachments ma JOIN recipients r ON r.message=ma.message WHERE ma.attachment=a.id AND r.actor=?))`,
        id,
        actor,
        actor,
      )
      .toArray();
    if (!file) {
      return reject(404, "attachment not found");
    }
    const bytes = await this.env.FILES.get(file.object_key);
    if (!bytes) {
      return reject(404, "attachment missing");
    }
    return { id, title: file.title, text: await bytes.text() };
  }
  private task(id: string, command: TaskCommand) {
    if (
      command._tag === "Claim" &&
      (!Number.isInteger(command.leaseMs) || command.leaseMs < 100 || command.leaseMs > 300_000)
    ) {
      return reject(400, "invalid lease");
    }
    return this.ctx.storage.transactionSync(() => {
      if (
        !this.sql
          .exec("SELECT message FROM recipients WHERE message=? AND actor=?", id, command.actor)
          .toArray()[0]
      ) {
        return reject(404, "task not found");
      }
      const [row] = this.sql.exec<TaskRow>("SELECT * FROM tasks WHERE message=?", id).toArray();
      if (!row) {
        return reject(404, "task not found");
      }
      const decision = decideTask(row, command, Date.now());
      if (decision._tag === "Reject") {
        return reject(409, decision.reason);
      }
      if (decision._tag === "Grant") {
        const token = crypto.randomUUID();
        this.sql.exec(
          "UPDATE tasks SET state=?,holder=?,token=?,until=? WHERE message=?",
          "claimed",
          decision.holder,
          token,
          decision.until,
          id,
        );
        return { token, until: decision.until };
      }
      this.sql.exec(
        "UPDATE tasks SET state=?,holder=NULL,token=NULL,until=NULL WHERE message=?",
        "complete",
        id,
      );
      return { complete: true };
    });
  }
  private async postCallback(request: Request) {
    if (this.env.SINK) {
      return await this.env.SINK.fetch(request);
    }
    return await fetch(request, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  }
  private callbackFor(actor: Actor) {
    return this.env.SINK
      ? `https://sink.invalid/${actor}`
      : decode(Schema.Record(Schema.String, Schema.String), JSON.parse(this.env.CALLBACKS ?? "{}"))[
          actor
        ];
  }
  private async subscribe(identity: Identity, input: typeof Subscribe.Type) {
    const { actor } = identity;
    const permitted = this.callbackFor(actor);
    if (permitted === undefined || permitted.length === 0 || input.delivery.url !== permitted) {
      return reject(403, "recipient callback required");
    }
    const url = new URL(permitted);
    if (url.protocol !== "https:" || url.username || url.password || url.hash || url.port) {
      return reject(400, "invalid callback URL");
    }

    secretBytes(input.delivery.secret);
    if (!this.env.SINK && identity.clientId === undefined) {
      return reject(403, "client grant required");
    }
    const clientId = identity.clientId ?? null;
    const [existing] = this.sql
      .exec<{ id: string }>(
        "SELECT id FROM subscriptions WHERE actor=? AND client_id IS ?",
        actor,
        clientId,
      )
      .toArray();
    const id = existing?.id ?? (clientId === null ? `sub-${actor}` : `sub-${actor}-${clientId}`);
    const challenge = crypto.randomUUID();
    const request = await signedRequest(
      input.delivery.url,
      crypto.randomUUID(),
      id,
      input.delivery.secret,
      { type: "verification", challenge },
    );
    const response = await this.postCallback(request);
    const proof: unknown = await readJson(response, 1024).catch(() => null);
    const verified = verifyChallenge(id, existing !== undefined, response.ok, challenge, proof);
    if (verified._tag === "InvalidProof") {
      return reject(400, "callback verification failed");
    }
    const expires = verifiedUntil(Date.now(), Boolean(this.env.SINK));
    this.ctx.storage.transactionSync(() => {
      const [current] = this.sql
        .exec<{ id: string }>(
          "SELECT id FROM subscriptions WHERE actor=? AND client_id IS ?",
          actor,
          clientId,
        )
        .toArray();
      if (decideSubscription(current?.id, verified) !== "Commit") {
        reject(409, "subscription changed during verification");
      }
      this.sql.exec(
        "INSERT INTO subscriptions VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET secret=excluded.secret,callback=excluded.callback,expires_at=excluded.expires_at",
        id,
        actor,
        input.delivery.secret,
        input.delivery.url,
        expires,
        clientId,
      );
    });
    await this.arm();
    return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false };
  }
  private async unsubscribe(identity: Identity, id: string) {
    const [owned] = this.sql
      .exec<{ id: string }>(
        "SELECT id FROM subscriptions WHERE actor=? AND client_id IS ? AND id=?",
        identity.actor,
        identity.clientId ?? null,
        id,
      )
      .toArray();
    if (decideSubscription(owned?.id, { _tag: "Unsubscribe", id }) !== "Remove") {
      return reject(404, "subscription not found");
    }
    const started = this.capture ? Date.now() : 0;
    const expired = this.ctx.storage.transactionSync(() => {
      const changed = this.sql.exec(
        "UPDATE deliveries SET status=? WHERE subscription=? AND status=?",
        "expired",
        id,
        "pending",
      );
      const count = this.expiredRows(changed);
      this.sql.exec("DELETE FROM subscriptions WHERE id=?", id);
      return count;
    });
    this.expiry("unsubscribed", expired, started);
    await this.arm();
    return {};
  }
  private async arm() {
    const [row] = this.sql
      .exec<{ due: number | null; expires: number | null }>(
        `SELECT min(d.next_at) due,min(s.expires_at) expires FROM deliveries d JOIN subscriptions s ON d.subscription=s.id WHERE d.status='pending'`,
      )
      .toArray();
    const wake = nextWakeup(row?.due ?? null, row?.expires ?? null, Date.now());
    await (wake._tag === "Idle"
      ? this.ctx.storage.deleteAlarm()
      : this.ctx.storage.setAlarm(wake.at));
  }
  private applyDelivery(id: string, state: Delivery) {
    if (state._tag === "Pending") {
      return this.sql.exec(
        "UPDATE deliveries SET attempt=?,next_at=? WHERE id=? AND status='pending'",
        state.attempt,
        state.nextAt,
        id,
      );
    }
    return this.sql.exec(
      "UPDATE deliveries SET attempt=?,status=? WHERE id=? AND status='pending'",
      state.attempt,
      state._tag.toLowerCase(),
      id,
    );
  }
  private expiredRows(changed: { readonly rowsWritten: number }) {
    if (!this.capture) {
      return 0;
    }
    try {
      // WARNING: Durable Object rowsWritten includes index updates. Read changes before the next statement.
      return changed.rowsWritten > 0
        ? this.sql.exec<{ count: number }>("SELECT changes() AS count").one().count
        : 0;
    } catch {
      return 0;
    }
  }
  private expiry(reason: ExpiryReason, count: number, started: number) {
    if (this.capture) {
      try {
        this.ctx.waitUntil(reportExpiry(this.capture, reason, count, started));
      } catch {
        // WARNING: A closed context must not affect a committed transition.
      }
    }
  }
  private async deliver(delivery: DeliveryRow) {
    const checkStarted = this.capture ? Date.now() : 0;
    const pending: Delivery = {
      _tag: "Pending",
      attempt: delivery.attempt,
      nextAt: delivery.next_at,
    };
    if (!this.env.SINK) {
      const { actor } = delivery;
      if (!actorRegistry(this.env.BOARD_ACTORS).includes(actor)) {
        this.expiry(
          "revoked",
          this.expiredRows(
            this.applyDelivery(delivery.id, transition(pending, { _tag: "Expire" })),
          ),
          checkStarted,
        );
        return;
      }
      const grant =
        delivery.client_id === null
          ? null
          : await this.env.AUTH_DB?.prepare(
              "SELECT client_id FROM board_client_grant WHERE client_id=? AND actor=? AND enabled=1",
            )
              .bind(delivery.client_id, actor)
              .first();
      if (!grant || this.callbackFor(actor) !== delivery.callback) {
        this.expiry(
          "revoked",
          this.expiredRows(
            this.applyDelivery(delivery.id, transition(pending, { _tag: "Expire" })),
          ),
          checkStarted,
        );
        return;
      }
    }
    const started = this.capture ? Date.now() : 0;
    let ok = false;
    let dependency: CallbackResult = "signing_failed";
    try {
      const request = await signedRequest(
        delivery.callback,
        delivery.event_id,
        delivery.subscription,
        delivery.secret,
        {
          eventId: delivery.event_id,
          name: "message.created",
          timestamp: new Date(delivery.created_at).toISOString(),
          data: { message_id: delivery.message },
          cursor: null,
        },
      );
      dependency = "transport_failed";
      ({ ok } = await this.postCallback(request));
      dependency = ok ? "accepted" : "rejected";
    } catch {
      console.error("callback transport failed", dependency);
    }
    const next = transition(
      pending,
      ok ? { _tag: "Accepted" } : { _tag: "Retry", now: Date.now(), sink: Boolean(this.env.SINK) },
    );
    const applied = this.applyDelivery(delivery.id, next);
    if (this.capture && next._tag !== "Expired") {
      try {
        this.ctx.waitUntil(
          reportCallback(
            this.capture,
            applied.rowsWritten,
            delivery.id,
            next.attempt,
            next._tag,
            started,
            dependency,
          ),
        );
      } catch {
        // WARNING: A closed execution context must not retry an already committed callback.
      }
    }
  }
  override async alarm() {
    const started = this.capture ? Date.now() : 0;
    const expired = this.sql.exec(
      `UPDATE deliveries SET status='expired' WHERE status='pending' AND subscription IN (SELECT id FROM subscriptions WHERE expires_at<=?)`,
      Date.now(),
    );
    this.expiry("elapsed", this.expiredRows(expired), started);
    const due = this.sql
      .exec<DeliveryRow>(
        `SELECT d.*,s.secret,s.callback,s.actor,s.client_id,COALESCE(e.event_id,d.id) AS event_id FROM deliveries d JOIN subscriptions s ON d.subscription=s.id LEFT JOIN event_log e ON e.actor=s.actor AND e.message=d.message WHERE d.status='pending' AND d.next_at<=? AND s.expires_at>? ORDER BY d.next_at LIMIT 32`,
        Date.now(),
        Date.now(),
      )
      .toArray();
    await Promise.all(
      due.map(async (delivery) => {
        await this.deliver(delivery);
      }),
    );
    await this.arm();
  }
  async dispatch(identity: Identity, method: string, params: unknown) {
    try {
      return { ok: true as const, value: await this.rpc(identity, method, params) };
    } catch (error) {
      if (error instanceof EventError) {
        return {
          ok: false as const,
          status: 200,
          code: error.code,
          message: error.message,
          data: error.data,
        };
      }
      if (error instanceof FaultError) {
        return { ok: false as const, status: error.status, message: error.message };
      }
      console.error("board dispatch error", error instanceof Error ? error.name : "unknown");
      return { ok: false as const, status: 500, message: "internal error" };
    }
  }
  private async rpc(identity: Identity, method: string, params: unknown) {
    switch (method) {
      case "initialize": {
        return {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {}, events: {} },
          serverInfo: { name: "board-local-pilot", version: "0.0.1" },
        };
      }
      case "tools/list": {
        return { tools: toolCatalog(actorRegistry(this.env.BOARD_ACTORS)) };
      }
      case "events/list": {
        return { events: [eventDefinition(identity.protocol === "modern" ? "poll" : "webhook")] };
      }
      case "events/poll": {
        return await this.events.poll(identity, params);
      }
      case "events/subscribe": {
        return await this.subscribe(identity, decode(Subscribe, params));
      }
      case "events/unsubscribe": {
        return await this.unsubscribe(identity, decode(StringId, params).id);
      }
      case "tools/call": {
        const call = decode(ToolCall, params);
        const args = call.arguments ?? {};
        let result: unknown;
        switch (call.name) {
          case "send_message": {
            result = await this.send(identity.actor, decode(Send, args));
            break;
          }
          case "list_inbox": {
            result = this.sql
              .exec<MessageRow>(
                `SELECT m.id,m.sender,m.text,m.topic,m.reply_to,m.kind,m.created_at,r.ack FROM messages m JOIN recipients r ON r.message=m.id WHERE r.actor=? ORDER BY created_at,id`,
                identity.actor,
              )
              .toArray();
            break;
          }
          case "read_message": {
            result = this.read(identity.actor, decode(StringId, args).id);
            break;
          }
          case "acknowledge": {
            result = this.acknowledge(identity.actor, decode(StringId, args).id);
            break;
          }
          case "upload_attachment": {
            result = await this.upload(identity, decode(Upload, args));
            break;
          }
          case "get_attachment": {
            result = await this.getAttachment(identity.actor, decode(StringId, args).id);
            break;
          }
          case "claim_task": {
            const { id, leaseMs } = decode(Claim, args);
            result = this.task(id, { _tag: "Claim", actor: identity.actor, leaseMs });
            break;
          }
          case "complete_task": {
            const { id, token } = decode(Complete, args);
            result = this.task(id, { _tag: "Complete", actor: identity.actor, token });
            break;
          }
          default: {
            return reject(404, "unknown tool");
          }
        }
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: { result },
        };
      }
      default: {
        return reject(404, "method not found");
      }
    }
  }
}

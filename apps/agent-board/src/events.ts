import type { DurableObjectStorage, SqlStorageValue } from "@cloudflare/workers-types";
import type { Data } from "effect";
import { Schema } from "effect";
import { EventError } from "./event-error.ts";
import type { Identity } from "./board.ts";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const EVENT_NAME = "message.created";
const MAX_PAGE = 100;
const MAX_CURSOR = 512;
const REPLAY_MS = 7 * 24 * 60 * 60 * 1000;
const RATE_WINDOW = 10_000;
const RATE_MAX = 20;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const invalid = () => new EventError(-32_602, "Invalid event parameters or cursor");
const Poll = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optional(Schema.Struct({})),
  cursor: Schema.optional(Schema.NullOr(Schema.String)),
  maxAgeMs: Schema.optional(Schema.Number),
  maxEvents: Schema.optional(Schema.Number),
});
const Position = Schema.Struct({ seq: Schema.Number });
interface Row extends Record<string, SqlStorageValue> {
  seq: number;
  event_id: string;
  message: string;
  created_at: number;
}
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCodePoint(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const fromB64url = (value: string) =>
  Uint8Array.from(
    atob(value.replaceAll("-", "+").replaceAll("_", "/")),
    (character) => character.codePointAt(0) ?? 0,
  );
const validInt = (value: number) => Number.isSafeInteger(value) && value >= 0;
const parsePoll = (params: unknown) => {
  const args =
    typeof params === "object" && params !== null && "arguments" in params
      ? params.arguments
      : undefined;
  if (
    args !== undefined &&
    (args === null ||
      typeof args !== "object" ||
      Array.isArray(args) ||
      Object.keys(args).length !== 0)
  ) {
    throw invalid();
  }
  const raw = Schema.decodeUnknownOption(Poll, { onExcessProperty: "error" })(params);
  if (raw._tag === "None") {
    throw invalid();
  }
  const input = raw.value;
  if (input.name !== EVENT_NAME) {
    throw new EventError(-32_023, "Event not found", { kind: "event" });
  }
  if (
    (input.maxAgeMs !== undefined && !validInt(input.maxAgeMs)) ||
    (input.maxEvents !== undefined && (!validInt(input.maxEvents) || input.maxEvents === 0))
  ) {
    throw invalid();
  }
  return input;
};
export const eventDefinition = (mode: "poll" | "webhook") => ({
  name: EVENT_NAME,
  description: "A new message for the authenticated recipient",
  delivery: [mode],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  payloadSchema: {
    type: "object",
    properties: { message_id: { type: "string" } },
    required: ["message_id"],
    additionalProperties: false,
  },
});

type CursorPlan = Data.TaggedEnum<{
  Snapshot: { high: number; truncated: boolean };
  Replay: { cursor: string; position: number };
}>;
const planCursor = (high: number, resume?: { cursor: string; position: number }) => {
  if (!resume || resume.position > high) {
    return { _tag: "Snapshot", high, truncated: resume !== undefined } satisfies CursorPlan;
  }
  return { _tag: "Replay", ...resume } satisfies CursorPlan;
};
const advanceCursor = (
  replay: Extract<CursorPlan, { _tag: "Replay" }>,
  start: number,
  page: readonly Row[],
) => {
  const end = page.at(-1)?.seq ?? start;
  return {
    end,
    retained: end === replay.position ? replay.cursor : undefined,
    truncated: start > replay.position,
  };
};

export class EventLedger {
  private key?: CryptoKey;
  private readonly rates = new Map<string, { since: number; count: number }>();
  private readonly storage: DurableObjectStorage;
  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    storage.transactionSync(() => {
      const { sql } = storage;
      sql.exec(`
        CREATE TABLE IF NOT EXISTS event_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, message TEXT NOT NULL, event_id TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(actor,message));
        CREATE INDEX IF NOT EXISTS event_recipient_seq ON event_log(actor,seq);
        CREATE INDEX IF NOT EXISTS event_recipient_age ON event_log(actor,created_at,seq);
        CREATE TABLE IF NOT EXISTS event_ledger_meta (id INTEGER PRIMARY KEY CHECK(id=1), key_material TEXT NOT NULL);
      `);
      if (sql.exec("SELECT id FROM event_ledger_meta WHERE id=1").toArray().length === 0) {
        sql.exec(`INSERT INTO event_log(actor,message,event_id,created_at)
          SELECT r.actor,m.id,COALESCE((SELECT d.id FROM deliveries d WHERE d.message=m.id AND d.subscription='sub-'||r.actor ORDER BY d.created_at,d.id LIMIT 1),m.id),m.created_at
          FROM recipients r JOIN messages m ON m.id=r.message ORDER BY m.created_at,m.id,r.actor`);
        sql.exec(
          "INSERT INTO event_ledger_meta VALUES(1,?)",
          b64url(crypto.getRandomValues(new Uint8Array(32))),
        );
      }
    });
  }
  record(actor: string, message: string, now: number) {
    const { sql } = this.storage;
    const [previous] = sql
      .exec<{ created_at: number }>(
        "SELECT created_at FROM event_log WHERE actor=? ORDER BY seq DESC LIMIT 1",
        actor,
      )
      .toArray();
    sql.exec(
      "INSERT INTO event_log(actor,message,event_id,created_at) VALUES(?,?,?,?)",
      actor,
      message,
      message,
      Math.max(now, previous?.created_at ?? 0),
    );
  }
  private static context(identity: Identity) {
    return encoder.encode(
      JSON.stringify([
        1,
        identity.workspace,
        identity.actor,
        identity.clientId ?? "local",
        EVENT_NAME,
        {},
      ]),
    );
  }
  private async getKey() {
    if (this.key !== undefined) {
      return this.key;
    }
    const [row] = this.storage.sql
      .exec<{ key_material: string }>("SELECT key_material FROM event_ledger_meta WHERE id=1")
      .toArray();
    if (row === undefined) {
      throw new Error("missing event cursor key");
    }
    this.key = await crypto.subtle.importKey(
      "raw",
      fromB64url(row.key_material),
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"],
    );
    return this.key;
  }
  private async seal(identity: Identity, seq: number) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: EventLedger.context(identity) },
      await this.getKey(),
      encoder.encode(JSON.stringify({ seq })),
    );
    return `v1.${b64url(iv)}.${b64url(new Uint8Array(data))}`;
  }
  private async open(identity: Identity, cursor: string) {
    if (cursor.length > MAX_CURSOR || !/^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/u.test(cursor)) {
      throw invalid();
    }
    const [, iv, data] = cursor.split(".");
    if (iv === undefined || data === undefined) {
      throw invalid();
    }
    try {
      const ivBytes = fromB64url(iv);
      const dataBytes = fromB64url(data);
      if (b64url(ivBytes) !== iv || b64url(dataBytes) !== data) {
        throw invalid();
      }
      const bytes = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: ivBytes, additionalData: EventLedger.context(identity) },
        await this.getKey(),
        dataBytes,
      );
      const result = Schema.decodeUnknownSync(Position)(JSON.parse(decoder.decode(bytes)));
      if (!validInt(result.seq)) {
        throw invalid();
      }
      return result.seq;
    } catch {
      throw invalid();
    }
  }
  private limit(identity: Identity, now: number) {
    const principal = JSON.stringify([identity.actor, identity.clientId ?? "local"]);
    const current = this.rates.get(principal);
    if (current !== undefined && now - current.since < RATE_WINDOW) {
      if (current.count >= RATE_MAX) {
        throw new EventError(-32_025, "Poll rate limit reached", {
          limit: "polls_per_10_seconds",
          max: RATE_MAX,
          retryAfterMs: Math.max(1, RATE_WINDOW - (now - current.since)),
        });
      }
      current.count += 1;
      return;
    }
    if (this.rates.size >= 256) {
      this.rates.clear();
    }
    this.rates.set(principal, { since: now, count: 1 });
  }
  async poll(identity: Identity, params: unknown) {
    const input = parsePoll(params);
    const now = Date.now();
    this.limit(identity, now);
    const { sql } = this.storage;
    const [latest] = sql
      .exec<{ seq: number }>(
        "SELECT seq FROM event_log WHERE actor=? ORDER BY seq DESC LIMIT 1",
        identity.actor,
      )
      .toArray();
    const high = latest?.seq ?? 0;
    const plan = planCursor(
      high,
      input.cursor === null || input.cursor === undefined
        ? undefined
        : { cursor: input.cursor, position: await this.open(identity, input.cursor) },
    );
    if (plan._tag === "Snapshot") {
      return {
        resultType: "complete",
        events: [],
        cursor: await this.seal(identity, plan.high),
        truncated: plan.truncated,
        hasMore: false,
        nextPollMs: 30_000,
      };
    }
    const { position } = plan;
    const maxEvents = Math.min(input.maxEvents ?? 50, MAX_PAGE);
    const floor = now - Math.min(input.maxAgeMs ?? REPLAY_MS, REPLAY_MS);
    const [skipped] = sql
      .exec<{ seq: number }>(
        "SELECT seq FROM event_log WHERE actor=? AND created_at<? AND seq>? ORDER BY created_at DESC,seq DESC LIMIT 1",
        identity.actor,
        floor,
        position,
      )
      .toArray();
    const start = skipped?.seq ?? position;
    const rows = sql
      .exec<Row>(
        "SELECT seq,event_id,message,created_at FROM event_log WHERE actor=? AND seq>? ORDER BY seq LIMIT ?",
        identity.actor,
        start,
        maxEvents + 1,
      )
      .toArray();
    const hasMore = rows.length > maxEvents;
    const page = rows.slice(0, maxEvents);
    const next = advanceCursor(plan, start, page);
    const cursor = next.retained ?? (await this.seal(identity, next.end));
    return {
      resultType: "complete",
      events: page.map((row) => ({
        eventId: row.event_id,
        name: EVENT_NAME,
        timestamp: new Date(row.created_at).toISOString(),
        data: { message_id: row.message },
      })),
      cursor,
      truncated: next.truncated,
      hasMore,
      nextPollMs: page.length === 0 ? 30_000 : 5000,
    };
  }
}

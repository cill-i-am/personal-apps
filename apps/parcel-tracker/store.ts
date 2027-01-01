import { drizzle } from "drizzle-orm/d1";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { and, eq } from "drizzle-orm";
import { Data, Effect } from "effect";
import type { D1Database } from "@cloudflare/workers-types";
import { z } from "zod";
import {
  StorageFailure,
  decode,
  validate,
  parcelSchema,
  stateSchema,
  statusSchema,
} from "./app/persisted.ts";
import { view } from "./app/domain.ts";
import type { Parcel } from "./app/domain.ts";
import { empty, begin, sync, evidence } from "./app/mail.ts";
import type { State, Get, Rules } from "./app/mail.ts";

export interface Env {
  DB: D1Database;
  ORIGIN: string;
  AUTH_SECRET: string;
  OWNER: string;
  CLIENT: string;
  SECRET: string;
  VAULT: string;
  ENABLED?: string;
}
const ledger = sqliteTable("ledger", {
  tenant: text().primaryKey(),
  version: integer().notNull(),
  body: text().notNull(),
});
interface Notice {
  id: string;
  parcel: string;
  kind: "parcel.status_changed" | "parcel.refund_received";
  status: string;
  at: string;
}
export interface Book {
  rows: Parcel[];
  state: State;
  outbox: Notice[];
  dismissed: string[];
}
const Conflict = Data.TaggedError("Conflict");
const writeResult = z.object({ meta: z.object({ changes: z.int().nonnegative() }) });
const string = z.string();
const bookSchema: z.ZodType<Book> = z.object({
  rows: z.array(parcelSchema),
  state: stateSchema,
  outbox: z.array(
    z.object({
      id: string,
      parcel: string,
      status: statusSchema,
      at: string,
      kind: z.enum(["parcel.status_changed", "parcel.refund_received"]),
    }),
  ),
  dismissed: z.array(string),
});
const presentParcel = (parcel: Parcel) => {
  const p = view(parcel);
  return {
    id: p.id,
    merchant: p.merchant,
    status: p.status,
    direction: p.direction,
    carrier: p.carrier,
    expected: p.expectedDate,
    delivered: p.deliveredAt,
    deadline: p.deadline,
    closed: !!(p.closedAt ?? ""),
    refund: p.refund?.status ?? null,
    amount: p.refund?.amount ?? p.refund?.expected ?? null,
    currency: p.currency,
    events: p.events
      .map(({ status, at }) => ({ status, at }))
      .toSorted((a, b) => a.at.localeCompare(b.at)),
  };
};
const reviewState = (book: Book, key: string) => {
  if (evidence(book.state, key)._tag !== "Review") {
    return "Missing";
  }
  return book.dismissed.includes(key) ? "Dismissed" : "Pending";
};

export interface WindowObservation {
  checkpoint?: { start: number; end: number; resumed: boolean };
}
export class Store {
  readonly env: Env;
  readonly tenant: string;
  constructor(env: Env, tenant: string) {
    this.env = env;
    this.tenant = tenant;
  }
  async parcel(id: string) {
    const row = await this.env.DB.prepare(
      `SELECT CASE WHEN json_valid(body) THEN
                json_type(body, '$.rows') = 'array' AND NOT EXISTS (
                  SELECT 1 FROM json_each(body, '$.rows') AS item
                  WHERE CASE WHEN item.type = 'object'
                    THEN json_type(item.value, '$.id') IS NOT 'text' ELSE 1 END
                ) END AS valid,
              CASE WHEN json_valid(body) THEN
                (SELECT item.value FROM json_each(body, '$.rows') AS item
                 WHERE CASE WHEN item.type = 'object'
                   THEN json_extract(item.value, '$.id') = ? END
                 LIMIT 1) END AS parcel
       FROM ledger WHERE tenant = ?`,
    )
      .bind(id, this.tenant)
      .first<{ valid: number | null; parcel: string | null }>();
    if (row && !(row.valid ?? 0)) {
      throw new StorageFailure(undefined);
    }
    const parcel = row && row.parcel !== null ? decode(row.parcel, parcelSchema) : undefined;
    if (parcel && parcel.id !== id) {
      throw new StorageFailure(undefined);
    }
    return parcel && presentParcel(parcel);
  }
  async load() {
    const row = await drizzle(this.env.DB)
      .select()
      .from(ledger)
      .where(eq(ledger.tenant, this.tenant))
      .get();
    const book: Book = row
      ? decode(row.body, bookSchema)
      : { rows: [], state: empty(), outbox: [], dismissed: [] };
    return { book, version: row?.version ?? 0 };
  }
  async save(book: Book, version: number) {
    validate(book, bookSchema);
    const db = drizzle(this.env.DB);
    const { tenant } = this;
    const values = { tenant, version: version + 1, body: JSON.stringify(book) };
    return await Effect.tryPromise({
      try: async () =>
        writeResult.parse(
          version === 0
            ? await db.insert(ledger).values(values).onConflictDoNothing().run()
            : await db
                .update(ledger)
                .set(values)
                .where(and(eq(ledger.tenant, tenant), eq(ledger.version, version)))
                .run(),
        ),
      catch: () => new StorageFailure(undefined),
    }).pipe(
      Effect.flatMap((r) =>
        r.meta.changes === 1 ? Effect.succeed(version + 1) : Effect.fail(new Conflict(undefined)),
      ),
      Effect.runPromise,
    );
  }
  async dismiss(key: string) {
    const { book, version } = await this.load();
    const state = reviewState(book, key);
    if (state === "Missing") {
      return false;
    }
    if (state === "Pending") {
      book.dismissed.push(key);
      await this.save(book, version);
    }
    return true;
  }
  async reconcile(get: Get, rules: Rules, now = Math.floor(Date.now() / 1000)) {
    const { result } = await this.reconcileObserved(get, rules, now, undefined);
    return result;
  }
  async reconcileObserved(
    get: Get,
    rules: Rules,
    now: number,
    observe: WindowObservation | undefined,
  ) {
    const { book, version } = await this.load();
    if (!rules.size) {
      throw new Error("Sender verification required");
    }
    const resumed = book.state.end !== undefined;
    const window = begin(book.state, now);
    const frozen = await this.save(book, version);
    if (observe) {
      observe.checkpoint = { ...window, resumed };
    }
    const before = new Map(book.rows.map((p) => [p.id, view(p).status]));
    const prior = observe ? JSON.stringify(book.rows) : undefined;
    const result = await sync(book.rows, book.state, get, rules, now);
    for (const p of book.rows) {
      const { status } = view(p);
      if (before.get(p.id) === status) {
        continue;
      }
      const last = p.events.at(-1);
      if (!last) {
        throw new StorageFailure(undefined);
      }
      if (!book.outbox.some((x) => x.id === last.id)) {
        book.outbox.push({
          id: last.id,
          parcel: p.id,
          kind: status === "refund_landed" ? "parcel.refund_received" : "parcel.status_changed",
          status,
          at: last.at,
        });
      }
    }
    const changed = prior !== undefined && prior !== JSON.stringify(book.rows);
    await this.save(book, frozen);
    return { result, changed };
  }
}
export const present = (book: Book) => {
  const parcels = book.rows.map(presentParcel);

  const review = Object.entries(book.state.review)
    .filter(([key]) => reviewState(book, key) === "Pending")
    .map(([key, v]) => ({ key, ...v }));
  return {
    parcels,
    review,
    candidates: Object.values(book.state.candidates ?? {}),
    through: book.state.through ?? null,
    retry: !!(book.state.end ?? 0),
  };
};

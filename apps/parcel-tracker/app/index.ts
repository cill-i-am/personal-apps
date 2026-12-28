import {
  defineApp,
  defineProvider,
  oauth2,
  userInterval,
  query as defineQuery,
  mutation,
  object,
  string,
  number,
  router,
} from "apps";
import type { QueryContext, MutationContext } from "apps";
import { always } from "apps/operations/approval";
import { add, close, find, record, refresh, update, view, states } from "./domain.ts";
import type { Parcel } from "./domain.ts";
import { registry } from "./adapters.ts";
import { scan } from "./mailbox.fixture.ts";
import { decode, parcelSchema, stateSchema } from "./persisted.ts";
import { empty, sync, begin, verified } from "./mail.ts";
import type { State, Get, Rules } from "./mail.ts";

const gmail = defineProvider({
  name: "Parcel Gmail Read Only",
  hosts: ["mail.example.invalid"],
  auth: {
    oauth: oauth2({
      discover: "https://auth.example.invalid",
      scopes: ["https://scope.example.invalid/auth/gmail.readonly"],
      authorizationParams: { access_type: "offline", prompt: "consent" },
    }),
  },
});
const requirements = { user: { accounts: { mailbox: gmail.many() } } };
type Reader = QueryContext<typeof requirements>;
type Writer = MutationContext<typeof requirements>;
type Executor = Pick<Reader["sql"], "exec">;
const bodies = (sql: Executor) =>
  sql.exec<{ body: string }>("SELECT body FROM parcels ORDER BY id").toArray();
const parse = (row: { body: string }) => decode(row.body, parcelSchema);
const load = async (ctx: Reader) => await Promise.resolve(bodies(ctx.sql).map(parse));
const select = (rows: Parcel[], dataset: string) => {
  if (dataset !== "personal" && dataset !== "synthetic") {
    throw new Error("Invalid dataset");
  }
  return rows.filter((p) => (p.dataset ?? "synthetic") === dataset);
};
const write = async <T>(
  ctx: Writer,
  dataset: string,
  fn: (all: Parcel[]) => T,
  checkpoint?: { expected: string; state: State },
) => {
  const snapshot = bodies(ctx.sql);
  const all = snapshot.map(parse);
  const before = all.map((p) => JSON.stringify(p));
  const selected = select(all, dataset);
  const { length } = selected;
  const result = await fn(selected);
  for (const [index, row] of select(all, dataset).entries()) {
    const next = selected[index];
    if (!next) {
      throw new Error("Missing selected parcel");
    }
    Object.assign(row, next);
  }
  all.push(...selected.slice(length));
  ctx.sql.transaction((tx) => {
    if (checkpoint) {
      const [row] = tx
        .exec<{ state: string }>("SELECT state FROM parcel_sync WHERE id=1")
        .toArray();
      if (row?.state !== checkpoint.expected) {
        throw new Error("Checkpoint changed");
      }
      tx.exec(
        "UPDATE parcel_sync SET state=? WHERE id=1",
        JSON.stringify(checkpoint.state),
      ).toArray();
    }
    const current = bodies(tx);
    if (
      current.length !== snapshot.length ||
      current.some((r, i) => r.body !== snapshot[i]?.body)
    ) {
      throw new Error("Concurrent change, retry");
    }
    for (const [i, p] of all.entries()) {
      const body = JSON.stringify(p);
      if (body !== before[i]) {
        tx.exec(
          "INSERT INTO parcels(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
          p.id,
          body,
        ).toArray();
      }
    }
  });
  return result;
};
const datasetSchema = string({
  description: "personal or synthetic. Legacy records are synthetic.",
});
const idSchema = string();
const identity = object({ id: idSchema });
const optional = () => string().optional();
const directionSchema = string({
  description: "inbound or outbound_return",
}).optional();
const fieldsSchema = {
  description: optional(),
  orderId: optional(),
  carrier: string({ description: [...registry.keys()].join(", ") }).optional(),
  trackingId: optional(),
  manualUrl: optional(),
  expectedDate: string({ description: "YYYY-MM-DD UTC" }).optional(),
  deadline: optional(),
  postagePaid: number().optional(),
  expectedRefund: number().optional(),
  currency: optional(),
};
const eventSchema = object({
  status: string({ description: states.join(", ") }),
  at: string({ description: "UTC timestamp ending in Z" }),
  detail: string(),
  source: string({ description: "manual, email_manual or forward" }).optional(),
  corrects: optional(),
  amount: number().optional(),
});
const source = (s?: string) => {
  if (s !== undefined && s !== "manual" && s !== "forward" && s !== "email_manual") {
    throw new Error("Reserved source");
  }
  return s ?? "manual";
};
const one = (p: Parcel) => {
  const parcel = view(p);
  const closed = (parcel.closedAt ?? "") ? " (closed)" : "";
  return { parcel, summary: `${parcel.merchant} • ${parcel.status}${closed}` };
};
const many = (parcels: ReturnType<typeof view>[]) => ({
  parcels,
  summary: `${parcels.length} matching parcels`,
});
const matchesStatus = (parcel: Parcel & { status: string }, filter: string) => {
  if (filter === "all") {
    return true;
  }
  const closed = parcel.closedAt !== null && parcel.closedAt !== "";
  if (filter === "closed") {
    return closed;
  }
  if (filter === "open") {
    return !closed;
  }
  return parcel.status === filter;
};
const approval = always();

const readCheckpoint = (sql: Executor) => {
  const [row] = sql.exec<{ state: string }>("SELECT state FROM parcel_sync WHERE id=1").toArray();
  return row ? decode(row.state, stateSchema) : empty();
};
export const build = (rules: Rules, transport: (ctx: Writer) => Get) => {
  const poll = mutation(
    {
      approval,
      input: object({}),
      description: "Read approved parcel mail and apply normalized events to personal parcels",
    },
    async (ctx: Writer) => {
      const get = transport(ctx);
      if (!rules.size) {
        throw new Error("Sender verification required");
      }
      const now = Math.floor(Date.now() / 1000);
      const state = ctx.sql.transaction((tx) => {
        const next = readCheckpoint(tx);
        begin(next, now);
        tx.exec(
          "INSERT OR REPLACE INTO parcel_sync(id,state) VALUES(1,?)",
          JSON.stringify(next),
        ).toArray();
        return next;
      });
      const checkpoint = { expected: JSON.stringify(state), state };
      try {
        return await write(
          ctx,
          "personal",
          async (rows) => await sync(rows, state, get, rules, now),
          checkpoint,
        );
      } catch {
        throw new Error("Parcel sync incomplete. Retry the saved window.");
      }
    },
  );
  return defineApp(requirements, {
    schedules: { parcel_updates: userInterval({ hours: 3 }, poll, {}) },
    tools: router({
      sync_parcel_mail: poll,
      parcel_mail_status: defineQuery(
        {
          input: object({}),
          description: "Last completed window and review reasons",
        },
        async (ctx: Reader) => {
          const state = await Promise.resolve(readCheckpoint(ctx.sql));
          const review = Object.values(state.review);
          return {
            through: state.through ?? null,
            retryEnd: state.end ?? null,
            review,
            summary: `${review.length} flagged messages`,
          };
        },
      ),
      list_parcels: defineQuery(
        {
          description:
            "List open parcels by default. Status accepts open, closed, all or event state.",
          input: object({
            dataset: datasetSchema.optional(),
            status: optional(),
            direction: directionSchema,
            merchant: optional(),
          }),
        },
        async (ctx: Reader, { dataset = "personal", status = "open", direction, merchant }) =>
          many(
            select(await load(ctx), dataset)
              .map(view)
              .filter(
                (p) =>
                  matchesStatus(p, status) &&
                  (!(direction ?? "") || p.direction === direction) &&
                  (!(merchant !== undefined && merchant !== "") ||
                    p.merchant.toLowerCase() === merchant.toLowerCase()),
              ),
          ),
      ),
      get_parcel: defineQuery(
        { description: "Get parcel and full event history", input: identity },
        async (ctx: Reader, { id }) => one(find(await load(ctx), id)),
      ),
      search_parcels: defineQuery(
        {
          description: "Search identifiers, descriptions and merchants including closed parcels",
          input: object({ dataset: datasetSchema.optional(), query: string() }),
        },
        async (ctx: Reader, { dataset = "personal", query }) =>
          many(
            select(await load(ctx), dataset)
              .filter((p) =>
                [p.id, p.trackingId, p.orderId, p.merchant, p.description, p.carrier].some(
                  (v) => v?.toLowerCase().includes(query.toLowerCase()) === true,
                ),
              )
              .map(view),
          ),
      ),
      add_parcel: mutation(
        {
          approval,
          description:
            "Add parcel. Personal returns accept original orderId instead of originalId. For email_manual use only the status as detail.",
          input: object({
            dataset: datasetSchema,
            ...fieldsSchema,
            merchant: string(),
            direction: directionSchema,
            originalId: optional(),
            event: eventSchema,
          }),
        },
        async (ctx: Writer, f) =>
          await write(ctx, f.dataset, (all) => one(add(all, f, source(f.event.source)))),
      ),
      update_parcel: mutation(
        {
          approval,
          description: "Patch parcel metadata",
          input: object({
            dataset: datasetSchema,
            ...fieldsSchema,
            id: idSchema,
            merchant: optional(),
          }),
        },
        async (ctx: Writer, { dataset, id, ...fields }) =>
          await write(ctx, dataset, (all) => one(update(all, find(all, id), fields))),
      ),
      record_event: mutation(
        {
          approval,
          description:
            "Append a manual or forwarded event. Use corrects with an event ID to replace its effect.",
          input: object({ dataset: datasetSchema, id: idSchema, event: eventSchema }),
        },
        async (ctx: Writer, { dataset, id, event }) =>
          await write(ctx, dataset, (all) => {
            const p = find(all, id);
            record(p, event, source(event.source));
            return one(p);
          }),
      ),
      close_parcel: mutation(
        {
          approval,
          description: "Explicitly close with reason after recording any refund",
          input: object({ dataset: datasetSchema, id: idSchema, reason: string() }),
        },
        async (ctx: Writer, { dataset, id, reason }) =>
          await write(ctx, dataset, (all) => one(close(find(all, id), reason))),
      ),
      refresh_parcel: mutation(
        {
          approval,
          description: "Refresh from synthetic carrier only",
          input: identity,
        },
        async (ctx: Writer, { id }) =>
          await write(ctx, "synthetic", async (all) => await refresh(find(all, id))),
      ),
      refresh_all_open: mutation(
        {
          approval,
          description: "Refresh open parcels from synthetic carriers only",
          input: object({}),
        },
        async (ctx: Writer) =>
          await write(ctx, "synthetic", async (all) => {
            const results = await Promise.all(
              all.filter((p) => !(p.closedAt !== null && p.closedAt !== "")).map(refresh),
            );
            return {
              results,
              summary: `${results.filter((r) => r.ok).length} of ${results.length} refreshed`,
            };
          }),
      ),
      scan_gmail: mutation(
        {
          approval,
          description: "Replay synthetic Gmail only, as of March 3 2026 UTC",
          input: object({ sinceDays: number().optional() }),
        },
        async (ctx: Writer, { sinceDays }) =>
          await write(ctx, "synthetic", (all) => {
            const count = () => all.reduce((n, p) => n + p.events.length, 0);
            const n = count();
            const ids = scan(all, sinceDays);
            const addedEvents = count() - n;
            return {
              ids,
              addedEvents,
              summary: `${addedEvents} synthetic events added`,
            };
          }),
      ),
    }),
  });
};
export default build(verified, (ctx) => {
  const accounts = ctx.user.accounts.mailbox;
  const [account] = accounts;
  if (!account || accounts.length !== 1) {
    throw new Error("Link exactly one personal read-only Gmail account");
  }
  return async (url) => {
    const response = await ctx.fetch(url, {
      method: "GET",
      redirect: "error",
      headers: { Authorization: `Bearer ${account.fields.access_token}` },
    });
    if (!response.ok) {
      throw new Error("Mail unavailable");
    }
    const data: unknown = await response.json();
    return data;
  };
});

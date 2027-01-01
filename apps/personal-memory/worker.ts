import { localCapture } from "@personal-apps/outcomes/capture";
import { instrument } from "@personal-apps/outcomes/http";
import { and, DrizzleQueryError, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { NonEmptyReadonlyArray } from "effect/Array";
import { isReadonlyArrayNonEmpty } from "effect/Array";
import type { TaggedEnum } from "effect/Data";
import * as Effect from "effect/Effect";
import { catch as recoverStatus, forEach as traverse } from "effect/Effect";
import * as S from "effect/Schema";

import { recordsTable } from "./schema.ts";

const slug = S.String.check(S.isPattern(/^[a-z0-9-]{1,80}$/u));
const recordKey = S.Struct({ project: slug, id: slug });
const note = S.String.check(S.isPattern(/\S/u));
export const record = S.Struct({
  ...recordKey.fields,
  kind: S.Literals(["decision", "open-question", "prediction"]),
  text: note,
  sources: S.NonEmptyArray(
    S.String.check(
      S.isPattern(/^https:\/\/[^\s/\\]+\/[^\s\\]*$/u),
      S.makeFilter((source) => (URL.canParse(source) ? undefined : "Expected a valid URL")),
    ),
  ),
});
const decodeStoredRecord = S.decodeUnknownEffect(S.fromJsonString(record), {
  onExcessProperty: "error",
});
export const archive = S.Struct({
  scope: S.Literal("personal"),
  version: S.Literal(1),
  records: S.Array(record),
});
const decode = <A>(schema: S.Codec<A, unknown>, value: unknown) =>
  S.decodeUnknownEffect(schema, { onExcessProperty: "error" })(value).pipe(
    Effect.mapError(() => 400),
  );
const db = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) => {
      const cause = error instanceof DrizzleQueryError ? error.cause : error;
      const status: 409 | 500 =
        cause instanceof Error &&
        cause.message ===
          "D1_ERROR: UNIQUE constraint failed: records.project, records.id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)"
          ? 409
          : 500;
      return status;
    },
  });
const storedRow = (r: typeof record.Type) => ({
  project: r.project,
  id: r.id,
  body: JSON.stringify(r),
});
type Restore = TaggedEnum<{
  Pending: { rows: NonEmptyReadonlyArray<typeof record.Type> };
  Restored: { count: number };
  Failed: { status: 409 | 500 };
}>;
type Pending = Extract<Restore, { _tag: "Pending" }>;
const planRestore = ({ records }: typeof archive.Type) =>
  (isReadonlyArrayNonEmpty(records)
    ? { _tag: "Pending", rows: records }
    : { _tag: "Restored", count: 0 }) satisfies Restore;
const finishRestore = (pending: Pending, event: "Committed" | 409 | 500) =>
  (event === "Committed"
    ? { _tag: "Restored", count: pending.rows.length }
    : { _tag: "Failed", status: event }) satisfies Restore;

const restoreBatch = async (d: ReturnType<typeof drizzle>, { rows }: Pending) => {
  const rowsPerD1Statement = 33;
  const statement = (start: number) =>
    d.insert(recordsTable).values(rows.slice(start, start + rowsPerD1Statement).map(storedRow));
  const rest = [];
  for (let i = rowsPerD1Statement; i < rows.length; i += rowsPerD1Statement) {
    rest.push(statement(i));
  }
  return await d.batch([statement(0), ...rest]);
};
const keyFilter = (key: typeof recordKey.Type) =>
  and(eq(recordsTable.project, key.project), eq(recordsTable.id, key.id));
const handle = (req: Request, binding: D1Database) =>
  Effect.gen(function* route() {
    const d = drizzle(binding);
    const { pathname, searchParams } = new URL(req.url);
    const body = () =>
      Effect.tryPromise({
        try: async () => await req.json<unknown>(),
        catch: () => 400,
      });
    if (req.method === "GET" && (pathname === "/export" || pathname === "/lookup")) {
      const select = d.select().from(recordsTable);
      const query =
        pathname === "/export"
          ? select
          : select.where(
              eq(recordsTable.project, yield* decode(slug, searchParams.get("project"))),
            );
      const rows = yield* db(
        async () => await query.orderBy(recordsTable.project, recordsTable.id).all(),
      );
      const records = yield* traverse(rows, (row) =>
        decodeStoredRecord(row.body).pipe(
          Effect.mapError(() => 500),
          Effect.filterOrFail(
            (r) => r.project === row.project && r.id === row.id,
            () => 500,
          ),
        ),
      );
      return Response.json(
        { scope: "personal", version: 1, records },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    if (req.method === "POST" && pathname === "/restore") {
      const plan = planRestore(yield* decode(archive, yield* body()));
      const result =
        plan._tag === "Pending"
          ? yield* db(async () => await restoreBatch(d, plan)).pipe(
              Effect.match({
                onSuccess: () => finishRestore(plan, "Committed"),
                onFailure: (status) => finishRestore(plan, status),
              }),
            )
          : plan;
      if (result._tag === "Failed") {
        return yield* Effect.fail(result.status);
      }
      return Response.json({ restored: result.count });
    }
    if (pathname !== "/records") {
      return yield* Effect.fail(404);
    }
    if (req.method === "POST") {
      const r = yield* decode(record, yield* body());
      yield* db(async () => await d.insert(recordsTable).values(storedRow(r)).run());
      return Response.json(r, { status: 201 });
    }
    if (req.method === "PUT" || req.method === "DELETE") {
      let statement;
      if (req.method === "PUT") {
        const r = yield* decode(record, yield* body());
        statement = d
          .update(recordsTable)
          .set({ body: JSON.stringify(r) })
          .where(keyFilter(r));
      } else {
        const key = yield* decode(recordKey, yield* body());
        statement = d.delete(recordsTable).where(keyFilter(key));
      }
      const result = yield* db(async () => await statement.run());
      return new Response(null, { status: result.meta.changes ? 204 : 404 });
    }
    return yield* Effect.fail(405);
  });
const worker = {
  fetch: async (req: Request, env: { DB: D1Database }) => {
    if (
      !["localhost", "127.0.0.1"].includes(new URL(req.url).hostname) ||
      req.headers.has("origin")
    ) {
      return new Response(null, { status: 403 });
    }
    return await Effect.runPromise(
      handle(req, env.DB).pipe(
        recoverStatus((error) => Effect.succeed(new Response(null, { status: error }))),
      ),
    );
  },
} satisfies ExportedHandler<{ DB: D1Database }>;

export default { fetch: instrument("memory", worker.fetch, localCapture) };

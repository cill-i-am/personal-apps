import { and, DrizzleQueryError, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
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
      return cause instanceof Error &&
        cause.message ===
          "D1_ERROR: UNIQUE constraint failed: records.project, records.id: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_PRIMARYKEY)"
        ? 409
        : 500;
    },
  });
const storedRow = (r: typeof record.Type) => ({
  project: r.project,
  id: r.id,
  body: JSON.stringify(r),
});
const restoreBatch = async (d: ReturnType<typeof drizzle>, rows: typeof archive.Type.records) => {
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
      const data = yield* decode(archive, yield* body());
      if (data.records.length > 0) {
        yield* db(async () => await restoreBatch(d, data.records));
      }
      return Response.json({ restored: data.records.length });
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
export default {
  async fetch(req: Request, env: { DB: D1Database }) {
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

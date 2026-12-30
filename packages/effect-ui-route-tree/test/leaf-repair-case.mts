import { Route, Router } from "@effect/ui";
import { Effect, Queue, Schema, Stream } from "effect";
import { atRoute, data, define, notFound, unavailable } from "effect-ui-route-tree";
import type { RouteIssue } from "effect-ui-route-tree";
import { shareRefreshableSection } from "effect-ui-route-tree/effect-ui";
import type { ObservedSnapshot } from "effect-ui-route-tree/effect-ui";

const check = (actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(JSON.stringify({ actual, expected }));
  }
};
const exerciseLayout = async (nested: boolean) => {
  const path = nested ? "/shelf/:id/entry" : "/project/:id/report";
  const identity = nested ? Schema.Literals(["missing", "repair"]) : Schema.Int;
  const routes = Route.union({
    Detail: Route.make(path, { params: { id: Schema.String }, search: { record: identity } }),
  });
  type Location = typeof routes.Type;
  const id = nested ? "west" : "7";
  const missing = nested ? "missing" : 0;
  const repaired = nested ? "repair" : 1;
  const initial = routes.Detail({ params: { id }, search: { record: missing } });
  const d = define<Location>();
  const reads: string[] = [];
  const parentReads: string[] = [];
  const siblingReads: string[] = [];
  let available = false;
  const parent = d.fromDeps(undefined, "owner", {
    deps: (r) => r.params.id,
    load: (recordId) =>
      Effect.sync(() => {
        parentReads.push(recordId);
        return `Owner ${recordId}`;
      }),
  });
  const leaf = d.fromDeps(parent, "detail", {
    deps: (r) => r.search.record,
    load: (key) =>
      Effect.suspend<string, RouteIssue, never>(() => {
        reads.push(String(key));
        if (key === missing) {
          return Effect.fail(notFound("Missing record"));
        }
        return available
          ? Effect.succeed(`Record ${key}`)
          : Effect.fail(unavailable("Temporarily unavailable"));
      }),
  });
  const sibling = d.fromDeps(undefined, "notes", {
    deps: (r) => r.params.id,
    load: (recordId) =>
      Effect.sync(() => {
        siblingReads.push(recordId);
        return `Notes ${recordId}`;
      }),
  });
  const view = (s: ObservedSnapshot<Location>) => ({
    parent: data(s, parent),
    record: data(s, leaf) ?? null,
    retry:
      s.boundary._tag === "Failed" &&
      s.boundary.segment === leaf.id &&
      s.boundary.issue._tag === "Unavailable",
  });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* runScenario() {
        const router = yield* Router.Router;
        const section = yield* shareRefreshableSection(routes, (r) => atRoute(r, leaf));
        const notes = yield* shareRefreshableSection(routes, (r) => atRoute(r, sibling));
        const watch = (session: typeof section) =>
          Effect.gen(function* runWatch() {
            const q = yield* Queue.unbounded<ObservedSnapshot<Location>>();
            yield* session.changes.pipe(
              Stream.filter((e) => e._tag === "Matched" && e.snapshot.boundary._tag !== "Pending"),
              Stream.runForEach((e) =>
                e._tag === "Matched" ? Queue.offer(q, e.snapshot) : Effect.void,
              ),
              Effect.forkScoped({ startImmediately: true }),
            );
            return q;
          });
        const detailEvents = yield* watch(section);
        const noteEvents = yield* watch(notes);
        const first = yield* Queue.take(detailEvents);
        if (first.boundary._tag !== "Failed" || first.boundary.issue._tag !== "NotFound") {
          throw new Error("Expected missing");
        }
        const missingTicket = first.boundary.retry;
        const missingView = view(first);
        check(missingView, { parent: `Owner ${id}`, record: null, retry: false });
        check(data(yield* Queue.take(noteEvents), sibling), `Notes ${id}`);
        yield* router.patchSearch(initial, { record: repaired });
        const failed = yield* Queue.take(detailEvents);
        if (failed.boundary._tag !== "Failed" || failed.boundary.issue._tag !== "Unavailable") {
          throw new Error("Expected infrastructure failure");
        }
        const { retry } = failed.boundary;
        const failedView = view(failed);
        check(failedView, { parent: `Owner ${id}`, record: null, retry: true });
        check(data(yield* Queue.take(noteEvents), sibling), `Notes ${id}`);
        check(yield* section.refresh(missingTicket, { timeout: 500 }), "Rejected");
        check(reads, [String(missing), String(repaired)]);
        available = true;
        check(yield* section.refresh(retry, { timeout: 500 }), "Ready");
        const repairedView = view(yield* Queue.take(detailEvents));
        check(repairedView, { parent: `Owner ${id}`, record: `Record ${repaired}`, retry: false });
        check(yield* section.refresh(retry, { timeout: 500 }), "Rejected");
        check(reads, [String(missing), String(repaired), String(repaired)]);
        check(parentReads, [id]);
        check(siblingReads, [id]);
        check(yield* section.refresh(leaf.id, { timeout: 500 }), "Ready");
        yield* Queue.take(detailEvents);
        check(reads, [String(missing), String(repaired), String(repaired), String(repaired)]);
        console.log(
          JSON.stringify({
            nested,
            missingView,
            failedView,
            repairedView,
            reads,
            parentReads,
            siblingReads,
            stale: "Rejected",
            idRefresh: "Ready",
          }),
        );
      }),
    ).pipe(
      Effect.provide(Router.memory({ routes, url: routes.print(initial) })),
      Effect.timeout("3 seconds"),
    ),
  );
};
await exerciseLayout(false);
await exerciseLayout(true);

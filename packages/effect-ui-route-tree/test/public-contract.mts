import { setImmediate as nextTurn } from "node:timers/promises";
import { Route, Router } from "@effect/ui";
import { Context, Effect, Layer, Schema, Stream } from "effect";
import type { PaneRestoration, PaneRowAnchor } from "effect-ui-route-tree/panes";
import { atRoute, data, define, forbidden, notFound, unavailable } from "effect-ui-route-tree";
import type { RouteSelection, Snapshot, RouteIssue } from "effect-ui-route-tree";
import { observe, shareRefreshableSection, redirectTo } from "effect-ui-route-tree/effect-ui";
import type { RefreshReceipt } from "effect-ui-route-tree/effect-ui";

const pages = Route.union({
  Home: Route.make("/"),
  Run: Route.make("/runs/:id", { params: { id: Schema.Number } }),
});
class Store extends Context.Service<Store, { label: (id: number) => string }>()("contract/Store") {}
const root = define<typeof pages.Type>().root(
  "root",
  () => "",
  () => Effect.void,
);
const run = define<typeof pages.cases.Run.Type>().fromDeps(root, "run", {
  deps: (page) => page.params.id,
  load: (id) => Store.use((service) => Effect.succeed({ label: service.label(id) })),
});
const exactId: "run" = run.id;
declare const snapshot: Snapshot<typeof pages.Type>;
// @ts-expect-error Published layout order is readonly; reverse a copy for a local ledger.
export type ReversePublishedFrames = typeof snapshot.frames.reverse;
const label: string | undefined = data(snapshot, run)?.label;
const selectedValue = data(snapshot, snapshot.location._tag === "Run" ? run : root);
const parentOrRun: Effect.Success<typeof Effect.void> | { label: string } = selectedValue;
// @ts-expect-error A selected producer can be the shell, which loaded no record.
const runRecord: { label: string } = selectedValue;
export { parentOrRun, runRecord };
// @ts-expect-error a missing route has no guaranteed loader output
const definite: string = data(snapshot, run)?.label;
const pick = pages.match({
  Home: (page) => atRoute(page, root),
  Run: (page) => atRoute(page, run),
});
const routed: Stream.Stream<unknown, never, Router.Router | Store> = observe(pages, pick);
// @ts-expect-error declarations must not silently discharge the caller's service
const missingStore: Stream.Stream<unknown, never, Router.Router> = observe(pages, pick);
// @ts-expect-error the native Home case has no numeric run ID
atRoute(pages.Home(), run);
export { exactId, label, definite, routed, missingStore };

const plain: Stream.Stream<unknown, never, Router.Router> = observe(pages, () => root);
Effect.runFork(
  Stream.runDrain(plain).pipe(Effect.provide(Router.memory({ routes: pages, url: "/" }))),
);

export const single = (c: import("effect-ui-route-tree/effect-ui").Revalidation) =>
  typeof c === "string" ? c : c.id;
const receipts = Effect.gen(function* verifyReceipts() {
  const observed = yield* shareRefreshableSection(pages, pick);
  const result: RefreshReceipt = yield* observed.refresh(run.id, { timeout: "1 second" });
  const targets: readonly string[] = [run.id, "unmounted-feature"];
  (yield* observed.refresh(targets, { timeout: 100 })) satisfies RefreshReceipt;

  // @ts-expect-error one-use failure tickets are not ordinary group targets
  yield* observed.refresh([run.id, { _tag: "RouteRetry", id: "x" }], { timeout: 100 });

  // @ts-expect-error receipts require a bounded wait, not a fire-and-forget command
  yield* observed.refresh(run.id);
  // @ts-expect-error unrecognized command objects are not route retry tickets
  yield* observed.refresh({ target: "run" }, { timeout: 5 });
  return result;
});
// @ts-expect-error the real Store requirement is not discharged by the new observer
const unprovided: Effect.Effect<
  RefreshReceipt,
  never,
  Router.Router | import("effect").Scope.Scope
> = receipts;
export { unprovided };

declare const visitReceipt: import("effect-ui-route-tree/effect-ui").RefreshableSectionSession<
  typeof pages.Type
>;
const passiveReceipt: Effect.Effect<import("effect-ui-route-tree/effect-ui").VisitOutcome> =
  visitReceipt.awaitVisit(0, { timeout: "1 second" });
// @ts-expect-error A URL is not a captured native navigation sequence.
visitReceipt.awaitVisit("/reports/A", { timeout: 10 });
// @ts-expect-error Passive waiting requires an explicit deadline.
visitReceipt.awaitVisit(0);
export { passiveReceipt };

declare const paneHost: PaneRestoration;
declare const traversal: boolean;
declare const viewport: HTMLElement;
paneHost.bind(viewport, "workflow", { content: viewport.firstElementChild, restore: traversal });
// @ts-expect-error the caller can indicate an actual traversal, not supply old coordinates
paneHost.bind(viewport, "workflow", { restore: [0, 700] });

const policy = (ok: boolean) =>
  Effect.fail(ok ? forbidden("Not admitted") : unavailable("Try later"));
const recoveredPolicy: Effect.Effect<string, Extract<RouteIssue, { _tag: "Unavailable" }>> = policy(
  false,
).pipe(Effect.catchTag("Forbidden", (e) => Effect.succeed(e.message)));
const ownMessage: string = notFound("Missing").message;
const ownTarget: string = redirectTo(pages, pages.Home()).to;
declare const showingRuns: boolean;
const activeSection = showingRuns ? pages.subset(["Run"]) : pages.subset(["Home"]);
const dynamicTarget = showingRuns ? pages.Run({ params: { id: 1 } }) : pages.Home();
redirectTo(pages, dynamicTarget);
// @ts-expect-error The active section may only own Home.
redirectTo(activeSection, pages.Run({ params: { id: 1 } }));
// @ts-expect-error catchTag only handled Forbidden; Unavailable still exists
const allCaught: Effect.Effect<string> = recoveredPolicy;
// @ts-expect-error generic errors still need to be discriminated before accessing a message
export type UndiscriminatedMessage = RouteIssue["message"];
export { ownMessage, ownTarget, allCaught };

interface SavedFilter {
  page: number;
  tags: string[];
}
interface ReportDeps {
  readonly report: string;
  readonly filter: SavedFilter;
}
declare const namedDependencies: ReportDeps;
declare const opaqueObject: object;
declare const ConstructOnly: abstract new () => { readonly value: number };
const namedReport = define<string>().fromDeps(undefined, "named", {
  ownership: "snapshot",
  deps: () => namedDependencies,
  load: (v) => {
    const id: string = v.report;
    // @ts-expect-error owned inputs are captured, even inside a named nested interface
    const append: unknown = v.filter.tags.push;
    if (append !== undefined) {
      throw new Error("Captured tags must not expose a mutation method");
    }
    return Effect.succeed(id);
  },
});
define<string>().fromDeps(undefined, "unknown", {
  // @ts-expect-error opaque object cannot promise declarative data fields
  deps: () => opaqueObject,
  load: () => Effect.void,
});
define<string>().fromDeps(undefined, "ctor", {
  // @ts-expect-error a constructor cannot be converted to a JSON record by mapping its prototype
  deps: () => ConstructOnly,
  load: () => Effect.void,
});
export { namedReport };

{
  const { RouteConfigurationError } = await import("effect-ui-route-tree");
  const kind: "RouteConfigurationError" = new RouteConfigurationError("config", { cause: 1 })._tag;
  if (kind !== "RouteConfigurationError") {
    throw new Error("Wrong error tag");
  }
}

const rowProjection: PaneRowAnchor = {
  capture: (y) => ({ key: "row", start: y - 4 }),
  locate: (key) => (key === "row" ? 24 : undefined),
};
paneHost.bind(viewport, "events", { rowAnchor: rowProjection });
paneHost.bind(viewport, "events", {
  // @ts-expect-error asynchronous lookups are not a valid viewport-coordinate projection
  rowAnchor: { ...rowProjection, locate: async () => await nextTurn(24) },
});
paneHost.bind(viewport, "events", {
  // @ts-expect-error frame payloads, elements and indices are not stable string row keys
  rowAnchor: { ...rowProjection, capture: () => ({ key: 23, start: 10 }) },
});

const runRoutes = define<typeof pages.cases.Run.Type>();
const withStore = runRoutes.provide(root, "withStore", {
  deps: (r) => r.params.id,
  layer: () => Layer.succeed(Store, { label: String }),
});
const chooseStoreParent = (local: boolean) => {
  const layout = runRoutes.child(
    local ? withStore : root,
    "layout",
    () => "",
    () => Effect.void,
  );
  return runRoutes.child(
    layout,
    "label",
    () => "",
    (r) => Store.useSync((s) => s.label(r.params.id)),
  );
};
export const checkStoreBoundary = (r: typeof pages.cases.Run.Type, local: boolean) => {
  // @ts-expect-error The root alternative needs a Store from its host.
  const closed: RouteSelection<typeof r, never> = atRoute(r, chooseStoreParent(local));
  return closed;
};

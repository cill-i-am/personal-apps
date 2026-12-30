import { isLocalRedirect, unavailable } from "./present.js";
import { isTargetList, makeReceiptController } from "./receipt.js";
import type { ReceiptController, ReceiptRequest, Refresh } from "./receipt.js";
import type { AwaitVisit } from "./visit.js";

import { Router } from "@effect/ui";
import type { Route } from "@effect/ui";
import { Deferred, Effect, Option, Random, Stream } from "effect";
import type { Duration, Scope } from "effect";
import { resolveLifecycle } from "./core.js";
import type {
  Boundary,
  RouteRequest,
  RouteChoice,
  SelectedServices,
  RouteSelector,
  Snapshot,
} from "./core.js";
import type { RetryTicket } from "./retry-ticket.js";

export type { VisitOutcome } from "./visit.js";
export type { RefreshReceipt } from "./receipt.js";
export { redirectTo } from "./redirect-to.js";

export { RetryTicket } from "./retry-ticket.js";
export type Revalidation = string | RetryTicket;
/** A single target/ticket, or one explicit set of affected feature ids. The
 * shallowest currently selected member covers all matching descendants. */
export type RevalidationInput = Revalidation | readonly string[];
export interface ObservedSnapshot<L> extends Snapshot<L> {
  readonly boundary:
    | Exclude<Boundary, { _tag: "Failed" }>
    | (Extract<Boundary, { _tag: "Failed" }> & { readonly retry: RetryTicket });
}
export interface ObserveOptions<R> {
  readonly pendingAfter?: Duration.Input;
  readonly trace?: boolean;
  readonly pending?: "progressive" | "first";
  /** A route ID invalidates only its currently matched subtree. */
  readonly revalidate?: Stream.Stream<RevalidationInput, never, R>;
}
export type SectionOutcome<L> =
  | { readonly _tag: "Matched"; readonly snapshot: ObservedSnapshot<L> }
  | { readonly _tag: "Outside"; readonly location: Router.Location };

interface StampSink<L> {
  begin: (seq: number, attempt: number) => void;
  record: (value: SectionOutcome<L>, seq: number, attempt: number) => void;
}

const nativeSubset = (section: Route.AnyUnion, host: Route.AnyUnion) => {
  if (section.setBase !== host.setBase || !("routes" in section) || !("routes" in host)) {
    return null;
  }
  const own = section.routes;
  const native = host.routes;
  if (own === null || typeof own !== "object" || native === null || typeof native !== "object") {
    return null;
  }
  if (
    Object.keys(own).every(
      (tag) => Object.hasOwn(native, tag) && Reflect.get(own, tag) === Reflect.get(native, tag),
    )
  ) {
    return own;
  }
  return null;
};

const sectionSource = <U extends Router.Routes, R, R2>(
  routes: U,
  select: RouteSelector<U["Type"], R>,
  options: ObserveOptions<R2>,
  stamps?: StampSink<U["Type"]>,
  receipts?: ReceiptController,
) =>
  Stream.unwrap(
    Effect.gen(function* observeRoutes() {
      const router = yield* Router.Router;
      const subset = routes === router.routes ? undefined : nativeSubset(routes, router.routes);
      const port = receipts ? yield* receipts.connect(() => router.location().seq) : undefined;
      let hops = 0;
      let expectedReplacement: { readonly seq: number; readonly url: string } | undefined;
      let pendingDispatch: Deferred.Deferred<undefined> | undefined;
      type L = U["Type"];
      type Outside = Extract<SectionOutcome<L>, { _tag: "Outside" }>;
      interface Departure {
        readonly exit: Outside;
        readonly seq: number;
        readonly attempt: number;
      }
      type Visit = RouteRequest<L> & { readonly seq: number; readonly attempt: number };
      interface Delivery {
        readonly snapshot: Snapshot<L>;
        readonly seq: number;
        readonly attempt: number;
      }
      const publish = (value: SectionOutcome<L>, seq: number, version: number) => {
        stamps?.record(value, seq, version);
        if (value._tag === "Outside") {
          port?.outside(seq, version);
        } else if (value.snapshot.boundary._tag !== "Pending") {
          port?.terminal(seq, version, value.snapshot.boundary._tag);
        }
        return Option.some(value);
      };
      interface Member {
        readonly id: string;
      }
      let selected: { readonly seq: number; readonly branch: readonly Member[] } | undefined;
      let carry:
        | {
            readonly seq: number;
            readonly members: Set<Member>;
            receipt?: { request: ReceiptRequest; member: Member };
          }
        | undefined;
      let attempt = 0;
      let matchedSeq: number | undefined;
      let outsideLocation: Router.Location | undefined;
      let issued:
        | { readonly id: string; readonly segment: string; readonly seq: number }
        | undefined;
      interface Source {
        readonly location: Router.Location;
        readonly command: RevalidationInput | undefined;
        readonly receipt?: ReceiptRequest;
      }
      const native = router.changes.pipe(
        Stream.map((location) => ({ location, command: undefined })),
      );
      const basic = options.revalidate
        ? Stream.merge(
            native,
            options.revalidate.pipe(
              Stream.map((command) => ({ location: router.location(), command })),
            ),
          )
        : native;
      const requests: Stream.Stream<Source, never, R2> = port
        ? Stream.merge(
            basic,
            port.requests.pipe(
              Stream.map((receipt) => ({
                location: router.location(),
                command: receipt.command,
                receipt,
              })),
            ),
          )
        : basic;
      const memberToRefresh = (
        location: Router.Location,
        command: string | readonly string[],
        receipt: ReceiptRequest | undefined,
      ) => {
        const member = selected?.branch.find(
          typeof command === "string" ? (n) => n.id === command : (n) => command.includes(n.id),
        );
        if (!selected || !member) {
          port?.finish(receipt, "Rejected");
          return null;
        }
        if (selected.seq !== location.seq) {
          if (carry?.seq !== location.seq) {
            carry = { seq: location.seq, members: new Set() };
          }
          if (receipt) {
            carry.receipt = { request: receipt, member };
          } else {
            carry.members.add(member);
          }
          return null;
        }
        return member.id;
      };
      const routeAt = ({ location, command }: Source) => {
        const sameOutside =
          command === undefined &&
          outsideLocation?.seq === location.seq &&
          outsideLocation.url === location.url;

        if (routes === router.routes || (subset && Object.hasOwn(subset, location.route._tag))) {
          return Option.some(location.route);
        }
        if (subset || sameOutside) {
          return Option.none();
        }
        return routes.parse(location.url);
      };
      const isCurrent = ({ receipt, location }: Source) => {
        if (receipt && (port?.owns(receipt) !== true || receipt.seq !== location.seq)) {
          port?.finish(receipt, "Abandoned");
          return false;
        }
        if (location.seq !== router.location().seq) {
          port?.finish(receipt, "Abandoned");
          return false;
        }
        return true;
      };
      const beginNativeVisit = (location: Router.Location) => {
        if (matchedSeq === location.seq || outsideLocation === location) {
          return false;
        }

        if (
          expectedReplacement?.seq !== location.seq ||
          location.action !== "replace" ||
          expectedReplacement.url !== router.routes.print(location.route)
        ) {
          hops = 0;
        }
        expectedReplacement = undefined;
        return true;
      };
      const retrySegment = (
        location: Router.Location,
        command: RetryTicket,
        receipt: ReceiptRequest | undefined,
      ) => {
        if (
          !issued ||
          command?._tag !== "RouteRetry" ||
          command.id !== issued.id ||
          issued.seq !== location.seq
        ) {
          port?.finish(receipt, "Rejected");
          return null;
        }
        return issued.segment;
      };
      const admit: (source: Source) => Option.Option<Visit | { outside: Departure }> = (source) => {
        if (!isCurrent(source)) {
          return Option.none();
        }
        const { location, command, receipt } = source;
        if (command === undefined && !beginNativeVisit(location)) {
          return Option.none();
        }
        let invalid: string | undefined;
        if (command !== undefined) {
          const segment =
            typeof command === "string" || isTargetList(command)
              ? memberToRefresh(location, command, receipt)
              : retrySegment(location, command, receipt);
          if (segment === null) {
            return Option.none();
          }
          invalid = segment;
        }
        issued = undefined;

        attempt += 1;
        const version = attempt;

        const parsed = routeAt(source);
        port?.begin(location.seq, version, receipt);
        stamps?.begin(location.seq, version);

        if (pendingDispatch) {
          if (command !== undefined) {
            hops = 0;
            expectedReplacement = undefined;
          }
          Deferred.doneUnsafe(pendingDispatch, Effect.succeed(undefined));
        }
        if (Option.isNone(parsed)) {
          if (carry?.seq === location.seq) {
            port?.finish(carry.receipt?.request, "Rejected");
          }
          matchedSeq = undefined;
          outsideLocation = location;
          selected = undefined;
          carry = undefined;
          return Option.some({
            outside: {
              exit: { _tag: "Outside", location },
              seq: location.seq,
              attempt: version,
            },
          });
        }
        matchedSeq = location.seq;
        outsideLocation = undefined;
        return Option.some({
          location: parsed.value,
          seq: location.seq,
          attempt: version,
          ...(invalid !== undefined && { invalidateFrom: invalid }),
        });
      };
      const carriedMembers = (input: Visit, branch: readonly Member[]) => {
        if (input.attempt !== attempt) {
          return null;
        }
        selected = { seq: input.seq, branch };
        const waiting = carry;
        if (!waiting || waiting.seq > input.seq) {
          return null;
        }
        carry = undefined;
        if (waiting.seq !== input.seq) {
          return null;
        }
        const held = waiting.receipt;
        if (held && port?.owns(held.request) === true) {
          if (input.seq !== router.location().seq) {
            port.finish(held.request, "Abandoned");
          } else if (branch.includes(held.member)) {
            port.bindAttempt(held.request, input.attempt);
            waiting.members.add(held.member);
          } else {
            port.finish(held.request, "Rejected");
          }
        }
        return waiting.members;
      };
      const retainSelection = (input: Visit, branch: readonly Member[]) => {
        const members = carriedMembers(input, branch);
        return members ? branch.find((n) => members.has(n))?.id : undefined;
      };
      const inputs = requests.pipe(
        Stream.map(admit),
        Stream.filter(Option.isSome),
        Stream.map((o) => o.value),
      );
      const redirectTarget = (to: string, host: typeof router.routes) => {
        const local =
          host.base() === "#"
            ? to.startsWith("#") && isLocalRedirect(to.slice(1))
            : isLocalRedirect(to);
        const target = local ? host.parse(to) : Option.none();
        return Option.isSome(target) ? Option.some(host.print(target.value)) : Option.none();
      };
      return resolveLifecycle<L, never, R2, R, Departure, Visit, Delivery>(
        inputs,
        select,
        {
          pending: options.pending ?? "progressive",
          trace: options.trace === true,
          ...(options.pendingAfter !== undefined && { pendingAfter: options.pendingAfter }),
        },
        (snapshot, input) => ({ snapshot, seq: input.seq, attempt: input.attempt }),
        options.revalidate === undefined && !port ? undefined : retainSelection,
      ).pipe(
        Stream.mapEffect((delivery) =>
          Effect.gen(function* deliverSection() {
            if (delivery.seq !== router.location().seq || delivery.attempt !== attempt) {
              return Option.none();
            }
            if ("exit" in delivery) {
              return publish(delivery.exit, delivery.seq, delivery.attempt);
            }
            const s = delivery.snapshot;
            const { boundary } = s;
            if (boundary._tag === "Ready") {
              hops = 0;
            }
            if (boundary._tag !== "Failed") {
              return publish(
                { _tag: "Matched", snapshot: { ...s, boundary } },
                delivery.seq,
                delivery.attempt,
              );
            }
            let { issue } = boundary;
            if (issue._tag === "Redirect") {
              const { to } = issue;
              const host = router.routes;
              const targetUrl = redirectTarget(to, host);
              const usable =
                Option.isSome(targetUrl) && targetUrl.value !== host.print(router.location().route);
              if (usable) {
                hops += 1;
              }
              if (!usable || hops > 8) {
                issue = unavailable("Invalid or looping route redirect.");
              } else {
                const sequence = router.location().seq;
                expectedReplacement = { seq: sequence + 1, url: targetUrl.value };
                const superseded = Deferred.makeUnsafe<undefined>();
                pendingDispatch = superseded;

                const locationAdvanced = router.changes.pipe(
                  Stream.filter((location) => location.seq !== sequence),
                  Stream.runHead,
                  Effect.flatMap(
                    Option.match({ onNone: () => Effect.never, onSome: () => Effect.void }),
                  ),
                );
                const dispatch = Effect.suspend(() =>
                  router.location().seq === sequence && delivery.attempt === attempt
                    ? router.navigate(to, { replace: true })
                    : Effect.void,
                );
                const result = yield* Effect.raceAllFirst([
                  dispatch,
                  locationAdvanced,
                  Deferred.await(superseded),
                ]).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      if (pendingDispatch === superseded) {
                        pendingDispatch = undefined;
                      }
                    }),
                  ),
                );
                if (
                  result === undefined ||
                  router.location().seq !== sequence ||
                  delivery.attempt !== attempt
                ) {
                  return Option.none();
                }
                expectedReplacement = undefined;
                issue = unavailable(
                  result === "blocked"
                    ? "Route redirect was blocked."
                    : "Route redirect did not change location.",
                );
              }
            }
            if (delivery.seq !== router.location().seq || delivery.attempt !== attempt) {
              return Option.none();
            }

            const id = `${(yield* Random.nextInt).toString(36)}.${(yield* Random.nextInt).toString(36)}.${delivery.attempt.toString(36)}`;
            const ticket: RetryTicket = { _tag: "RouteRetry", id };
            issued = { id, segment: boundary.segment, seq: delivery.seq };
            return publish(
              {
                _tag: "Matched",
                snapshot: { ...s, boundary: { ...boundary, issue, retry: ticket } },
              },
              delivery.seq,
              delivery.attempt,
            );
          }),
        ),
        Stream.filter(Option.isSome),
        Stream.map((o) => o.value),
      );
    }),
  );

/** Matched snapshots only. A native sibling outside the observed union still retires the branch. */
export function observe<U extends Router.Routes, C extends RouteChoice<U["Type"]>, R2 = never>(
  routes: U,
  select: (location: U["Type"]) => C,
  options?: ObserveOptions<R2>,
): Stream.Stream<ObservedSnapshot<U["Type"]>, never, Router.Router | SelectedServices<C> | R2>;
export function observe<U extends Router.Routes, R, R2 = never>(
  routes: U,
  select: RouteSelector<U["Type"], R>,
  options?: ObserveOptions<R2>,
): Stream.Stream<ObservedSnapshot<U["Type"]>, never, Router.Router | R | R2>;
export function observe<U extends Router.Routes, R, R2 = never>(
  routes: U,
  select: RouteSelector<U["Type"], R>,
  options: ObserveOptions<R2> = {},
) {
  return sectionSource(routes, select, options).pipe(
    Stream.filter((e) => e._tag === "Matched"),
    Stream.map((e) => e.snapshot),
  );
}

/** Observe a nested union without inventing a catch-all. Outside never carries old section data. */
export function observeSection<
  U extends Router.Routes,
  C extends RouteChoice<U["Type"]>,
  R2 = never,
>(
  routes: U,
  select: (location: U["Type"]) => C,
  options?: ObserveOptions<R2>,
): Stream.Stream<SectionOutcome<U["Type"]>, never, Router.Router | SelectedServices<C> | R2>;
export function observeSection<U extends Router.Routes, R, R2 = never>(
  routes: U,
  select: RouteSelector<U["Type"], R>,
  options?: ObserveOptions<R2>,
): Stream.Stream<SectionOutcome<U["Type"]>, never, Router.Router | R | R2>;
export function observeSection<U extends Router.Routes, R, R2 = never>(
  routes: U,
  select: RouteSelector<U["Type"], R>,
  options: ObserveOptions<R2> = {},
) {
  return sectionSource(routes, select, options);
}

/** A live state signal, not a transition log or a route cache. */
export interface SectionSession<L> {
  readonly changes: Stream.Stream<SectionOutcome<L>>;
  readonly current: Effect.Effect<Option.Option<SectionOutcome<L>>>;
}

const sharedSession = <U extends Router.Routes, R, R2>(
  routes: U,
  select: RouteSelector<U["Type"], R>,
  options: ObserveOptions<R2>,
  receipts?: ReceiptController,
) =>
  Effect.gen(function* shareRoutes() {
    type State = SectionOutcome<U["Type"]>;
    const router = yield* Router.Router;
    let last: State | undefined;
    let seq = -1;
    let attempt = -1;
    let live: object | undefined;
    let closed = false;
    const source = Stream.unwrap(
      Effect.gen(function* source() {
        const owner = {};
        live = owner;
        last = undefined;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (live === owner) {
              live = undefined;
              last = undefined;
            }
          }),
        );
        return sectionSource(
          routes,
          select,
          options,
          {
            begin: (s, a) => {
              if (live === owner) {
                seq = s;
                attempt = a;
                last = undefined;
              }
            },
            record: (v, s, a) => {
              if (live === owner && s === seq && a === attempt) {
                last = v;
              }
            },
          },
          receipts,
        );
      }),
    );
    const feed = yield* Stream.share(source, { capacity: 1, strategy: "sliding", replay: 1 });
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closed = true;
        live = undefined;
        last = undefined;
      }),
    );

    const readLive = (value: State | undefined) => {
      const location = router.location();
      if (closed || live === undefined || location.seq !== seq || value !== last) {
        return null;
      }

      return value?._tag === "Outside" && value.location !== location
        ? { _tag: "Outside" as const, location }
        : value;
    };
    return {
      current: Effect.sync(() => Option.fromNullishOr(readLive(last))),
      changes: feed.pipe(
        Stream.map(readLive),
        Stream.filter((value): value is State => value !== undefined && value !== null),
      ),
    };
  });

/** Native ref-counted sharing. A read of current never starts a route, and
 * checks native history even before an asynchronous changes subscriber runs. */
export function shareSection<U extends Router.Routes, C extends RouteChoice<U["Type"]>, R2 = never>(
  routes: U,
  select: (location: U["Type"]) => C,
  options?: ObserveOptions<R2>,
): Effect.Effect<
  SectionSession<U["Type"]>,
  never,
  Scope.Scope | Router.Router | SelectedServices<C> | R2
>;
export function shareSection<U extends Router.Routes, R, R2 = never>(
  routes: U,
  select: RouteSelector<U["Type"], R>,
  options?: ObserveOptions<R2>,
): Effect.Effect<SectionSession<U["Type"]>, never, Scope.Scope | Router.Router | R | R2>;
export function shareSection<U extends Router.Routes, R, R2 = never>(
  routes: U,
  select: RouteSelector<U["Type"], R>,
  options: ObserveOptions<R2> = {},
) {
  return sharedSession(routes, select, options);
}

/** Opt-in completion for a command targeting an already observed visit. */
export interface RefreshableSectionSession<L> extends SectionSession<L> {
  readonly refresh: Refresh;
  readonly awaitVisit: AwaitVisit;
}
export function shareRefreshableSection<
  U extends Router.Routes,
  C extends RouteChoice<U["Type"]>,
  R2 = never,
>(
  routes: U,
  select: (location: U["Type"]) => C,
  options?: ObserveOptions<R2>,
): Effect.Effect<
  RefreshableSectionSession<U["Type"]>,
  never,
  Scope.Scope | Router.Router | SelectedServices<C> | R2
>;
export function shareRefreshableSection<U extends Router.Routes, R, R2 = never>(
  routes: U,
  select: RouteSelector<U["Type"], R>,
  options?: ObserveOptions<R2>,
): Effect.Effect<RefreshableSectionSession<U["Type"]>, never, Scope.Scope | Router.Router | R | R2>;
export function shareRefreshableSection<U extends Router.Routes, R, R2 = never>(
  routes: U,
  select: RouteSelector<U["Type"], R>,
  options: ObserveOptions<R2> = {},
) {
  return Effect.suspend(() => {
    const controller = makeReceiptController();
    return Effect.map(sharedSession(routes, select, options, controller), (session) => ({
      ...session,
      refresh: controller.refresh,
      awaitVisit: controller.awaitVisit,
    }));
  });
}

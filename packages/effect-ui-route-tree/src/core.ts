import { ownFrame, output } from "./frames.js";
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Scope,
  Stream,
} from "effect";
import type { Tracer } from "effect";
import { unavailable } from "./present.js";
import type { Frame, RouteIssue } from "./present.js";

export const selectedLocation = Symbol.for("effect-ui-route-tree/internal/v2/selected-location");
export const selectedSegment = Symbol.for("effect-ui-route-tree/internal/v2/selected-segment");
const prepare = Symbol.for("effect-ui-route-tree/internal/v2/prepare");
const availableServices = Symbol.for("effect-ui-route-tree/internal/v2/services");
declare const externalRequirements: unique symbol;
const independentRead = Symbol.for("effect-ui-route-tree/internal/v1/independent");
interface Committed {
  readonly frame: Frame;
  readonly services: Context.Context<never>;
}
interface Prepared<R> {
  readonly key: string;
  readonly load: (
    parent: Frame | undefined,
    services: Context.Context<never>,
  ) => Effect.Effect<Committed, RouteIssue, R | Scope.Scope>;
  readonly check?: (
    parent: Frame | undefined,
    services: Context.Context<never>,
  ) => Effect.Effect<void, RouteIssue, R | Scope.Scope>;
}
export interface Segment<L, A, R> extends SegmentServices<never> {
  readonly [externalRequirements]?: { readonly services: R };
  readonly id: string;
  readonly parent: Erased<L, R> | undefined;
  readonly key: (location: L) => string;
  readonly [prepare]: (
    location: L,
    identity: { readonly id: string; readonly parent: object | undefined },
    selectedKey: () => string,
  ) => Prepared<R>;
  readonly [output]: (frame: Frame, identity: object) => frame is Frame<A>;
  readonly [independentRead]?: true;
}
type Erased<L, R> = Segment<L, unknown, R>;
interface Bound<R> {
  readonly node: Erased<never, R>;
  readonly id: string;
  readonly plan: () => Prepared<R>;
}
/** Evidence from one dispatch of an already-decoded location. The narrow
 * segment cannot be loaded later with another variant or matched value. */
export interface RouteSelection<out L, out R> {
  readonly [selectedLocation]: L;
  readonly [selectedSegment]: () => readonly Bound<R>[];
}
export type RouteChoice<L> = Erased<L, unknown> | RouteSelection<L, unknown>;
/** Infer each case's external requirements before taking their union. This never exposes a provider's internal services. */
export type SelectedServices<C> =
  C extends RouteSelection<unknown, infer R>
    ? R
    : C extends { readonly [externalRequirements]?: { readonly services: infer R } }
      ? R
      : never;
export type RouteSelector<L, R> = (location: L) => Erased<L, R> | RouteSelection<L, R>;
type Load<L, P, A, R> = (location: L, parent: P) => Effect.Effect<A, RouteIssue, R | Scope.Scope>;
interface Admission<L, P, R> {
  readonly beforeLoad: (location: L, parent: P) => Effect.Effect<void, RouteIssue, R | Scope.Scope>;
}
/** Immutable decoded URL data. Defaults and omitted optional values must be made explicit. */
export type LoaderDependencies =
  | string
  | number
  | boolean
  | null
  | readonly LoaderDependencies[]
  | { readonly [key: string]: LoaderDependencies };
/** The loader owns a read-only snapshot, never the caller's mutable object. */
export type Captured<D> = [LoaderDependencies] extends [D]
  ? LoaderDependencies
  : D extends string | number | boolean | null
    ? D
    : { readonly [K in keyof D]: Captured<D[K]> };
type DeclaredData<T> = T extends LoaderDependencies
  ? T
  : T extends ((...args: never[]) => unknown) | (abstract new (...args: never[]) => unknown)
    ? T
    : T extends object
      ? keyof T extends never
        ? T
        : { [K in keyof T]: DeclaredData<T[K]> }
      : T;
type CheckedDeps<D> = D & NoInfer<[DeclaredData<D>] extends [LoaderDependencies] ? unknown : never>;

/** An authoring defect, not a recoverable RouteIssue. The literal tag also
 * works for trusted errors from an independently bundled feature. */
export class RouteConfigurationError extends Error {
  get _tag() {
    return "RouteConfigurationError" as const;
  }
  constructor(message?: string, options?: ErrorOptions) {
    super(message, options);
    Object.defineProperty(this, "name", { configurable: true, enumerable: false, writable: true });
    this.name = "RouteConfigurationError";
  }
}
const field = (o: object, k: PropertyKey) => {
  const d = Object.getOwnPropertyDescriptor(o, k);
  if (d?.enumerable !== true || !("value" in d)) {
    throw new RouteConfigurationError("Route dependencies require own enumerable data fields");
  }
  const value: unknown = d.value;
  return value;
};
const dependencyKey = (input: unknown, owned = false) => {
  const visiting = new Set<object>();
  const encode: (x: unknown) => string = (x) => {
    if (x === null || typeof x === "string" || typeof x === "boolean") {
      return JSON.stringify(x);
    }
    if (typeof x === "number" && Number.isFinite(x)) {
      return Object.is(x, -0) ? "-0" : JSON.stringify(x);
    }
    if (typeof x !== "object") {
      throw new RouteConfigurationError("Route dependencies must be finite JSON data");
    }
    if (visiting.has(x)) {
      throw new RouteConfigurationError("Cyclic route dependencies");
    }
    visiting.add(x);
    const proto: unknown = Object.getPrototypeOf(x);
    let result: string;
    if (Array.isArray(x)) {
      if (owned && (proto !== Array.prototype || Reflect.ownKeys(x).length !== x.length + 1)) {
        throw new RouteConfigurationError(
          "Route dependency arrays must be plain and dense without extra fields",
        );
      }
      const parts: string[] = [];
      for (let i = 0; i < x.length; i += 1) {
        parts.push(encode(owned ? field(x, i) : x[i]));
      }
      result = `[${parts.join(",")}]`;
    } else {
      if (proto !== null && proto !== Object.prototype) {
        throw new RouteConfigurationError("Route dependencies must be plain records or arrays");
      }
      if (owned) {
        const keys = Reflect.ownKeys(x);
        if (!keys.every((k): k is string => typeof k === "string")) {
          throw new RouteConfigurationError("Route dependency fields must have string keys");
        }
        result = `{${keys
          .toSorted()
          .map((k) => `${JSON.stringify(k)}:${encode(field(x, k))}`)
          .join(",")}}`;
      } else {
        result = `{${Object.keys(x)
          .toSorted()
          .map((k) => `${JSON.stringify(k)}:${encode(Reflect.get(x, k))}`)
          .join(",")}}`;
      }
    }
    visiting.delete(x);
    return result;
  };
  return encode(input);
};
const freezeSnapshot = (x: unknown) => {
  if (x !== null && typeof x === "object") {
    for (const key of Object.keys(x)) {
      freezeSnapshot(field(x, key));
    }
    Object.freeze(x);
  }
};
const capture = <D>(input: CheckedDeps<D>) => {
  const key = dependencyKey(input, true);
  const detached = input !== null && typeof input === "object";
  const scalar = detached ? undefined : input;
  const matches = (candidate: unknown): candidate is Captured<D> =>
    dependencyKey(candidate, true) === key;
  const read = () => {
    const value: unknown = detached ? JSON.parse(key) : scalar;
    if (!matches(value)) {
      throw new RouteConfigurationError("Route snapshot disagrees with its dependency key");
    }
    freezeSnapshot(value);
    return value;
  };
  return { key, read };
};

type ParentValue<L, P> = P extends Segment<L, infer A, unknown> ? A : undefined;
/** Opaque compile-time evidence of services supplied by an ancestor.
 * A nameable type lets a feature package emit its declarations without
 * exporting the private symbol or requiring consumers to annotate segments. */
export interface SegmentServices<S> {
  readonly [availableServices]: (context: Context.Context<never>) => context is Context.Context<S>;
}
type SuppliedBy<P> = P extends SegmentServices<infer S> ? S : never;
type MissingFrom<P, Services> = P extends unknown ? Exclude<Services, SuppliedBy<P>> : never;
type Available<P> = Exclude<SuppliedBy<P>, MissingFrom<P, SuppliedBy<P>>>;
type Named<Id extends string, T> = T & { readonly id: Id };
type Parent<L> = Erased<L, unknown> | undefined;
const parentValue = <L, P extends Parent<L>>(parent: P, frame: Frame | undefined) => {
  const value = frame?.value;
  const valid = (candidate: unknown): candidate is ParentValue<L, P> =>
    parent === undefined
      ? frame === undefined && candidate === undefined
      : frame !== undefined && parent[output](frame, parent) && Object.is(candidate, frame.value);
  if (valid(value)) {
    return value;
  }
  throw new RouteConfigurationError("Mismatched parent frame");
};
const contextFor = <P extends Parent<never>>(parent: P, services: Context.Context<never>) => {
  const admitted = (ctx: Context.Context<never>): ctx is Context.Context<Available<P>> =>
    parent ? parent[availableServices](ctx) : Context.isContext(ctx);
  if (!admitted(services)) {
    throw new RouteConfigurationError("Mismatched provider context");
  }
  return services;
};
const inBranch = <A, R, S>(
  task: Effect.Effect<A, RouteIssue, R | Scope.Scope>,
  services: Context.Context<S>,
) =>
  Effect.scope.pipe(
    Effect.flatMap((scope) =>
      Effect.provideContext(task, Context.add(services, Scope.Scope, scope)),
    ),
  );
const segment = <L, P extends Parent<L>, A, R, G, Id extends string, Adds = never, PR = never>(
  parent: P & (Erased<L, PR> | undefined),
  id: Id,
  project: (
    location: L,
    selectedKey?: () => string,
  ) => {
    key: string;
    load: (
      frame: Frame | undefined,
    ) => Effect.Effect<
      { value: A; additional: Context.Context<Adds> },
      RouteIssue,
      R | Scope.Scope
    >;
  },
  guard:
    | ((location: L, frame: Frame | undefined) => Effect.Effect<void, RouteIssue, G | Scope.Scope>)
    | undefined,
  independent = false,
  directKey?: (location: L) => string,
) => {
  const frames = new WeakMap<Frame, object>();
  const contexts = new WeakSet<Context.Context<never>>();
  type Needs = PR | Exclude<R | G, Available<P> | Scope.Scope>;
  const node: Named<Id, Segment<L, A, Needs> & SegmentServices<Available<P> | Adds>> = {
    id,
    parent,
    key: directKey ?? ((location) => project(location).key),
    [output]: (frame: Frame, identity: object): frame is Frame<A> => frames.get(frame) === identity,
    [availableServices]: (
      ctx: Context.Context<never>,
    ): ctx is Context.Context<Available<P> | Adds> =>
      contexts.has(ctx) ||
      (independent && (parent === undefined || parent[availableServices](ctx))),
    ...(independent && { [independentRead]: true }),
    [prepare]: (location: L, identity, selectedKey) => {
      if (identity.parent !== parent) {
        throw new RouteConfigurationError("Route parent changed after construction");
      }
      const run = project(location, selectedKey);
      return {
        key: run.key,
        ...(guard && {
          check: (frame: Frame | undefined, ctx: Context.Context<never>) =>
            inBranch(guard(location, frame), contextFor(parent, ctx)),
        }),
        load: (frame, ctx) => {
          const inherited = contextFor(parent, ctx);
          return Effect.map(inBranch(run.load(frame), inherited), (result) => {
            const services = Context.merge(inherited, result.additional);
            const owned = ownFrame(identity, run.key, result.value);
            frames.set(owned, identity);
            contexts.add(services);
            return { frame: owned, services };
          });
        },
      };
    },
  };
  return node;
};
const ordinary = <A>(value: A) => ({ value, additional: Context.empty() });
const projected =
  <L>() =>
  <
    P extends Segment<L, unknown, unknown> | undefined,
    const D,
    A,
    R,
    G = never,
    const Id extends string = string,
    PR = never,
  >(
    parent: P & (Erased<L, PR> | undefined),
    id: Id,
    definition: {
      readonly deps: (location: L) => CheckedDeps<D>;

      readonly beforeLoad?: (
        location: L,
        parent: ParentValue<L, P>,
      ) => Effect.Effect<void, RouteIssue, G | Scope.Scope>;
    } & (
      | {
          readonly ownership: "snapshot";
          readonly load: Load<NoInfer<Captured<D>>, ParentValue<L, P>, A, R>;
        }
      | { readonly ownership?: undefined; readonly load: Load<NoInfer<D>, ParentValue<L, P>, A, R> }
    ),
  ) => {
    const check = definition.beforeLoad;
    return segment<L, P, A, R, G, Id, never, PR>(
      parent,
      id,
      (location) => {
        const deps = definition.deps(location);
        if (definition.ownership === "snapshot") {
          const { key, read } = capture<D>(deps);
          return {
            key,
            load: (frame: Frame | undefined) =>
              Effect.map(definition.load(read(), parentValue<L, P>(parent, frame)), ordinary),
          };
        }
        return {
          key: dependencyKey(deps),
          load: (frame: Frame | undefined) =>
            Effect.map(definition.load(deps, parentValue<L, P>(parent, frame)), ordinary),
        };
      },
      check && ((location, frame) => check(location, parentValue<L, P>(parent, frame))),
      false,
    );
  };
const children =
  <L>() =>
  <P extends Erased<L, unknown>, A, R, G = never, const Id extends string = string, PR = never>(
    parent: P & Erased<L, PR>,
    id: Id,
    key: (location: L) => string,
    load: Load<L, NoInfer<ParentValue<L, P>>, A, R>,
    admission?: Admission<L, NoInfer<ParentValue<L, P>>, G>,
  ) =>
    segment<L, P, A, R, G, Id, never, PR>(
      parent,
      id,
      (location, selectedKey) => ({
        key: selectedKey === undefined ? key(location) : selectedKey(),
        load: (frame) => Effect.map(load(location, parentValue<L, P>(parent, frame)), ordinary),
      }),
      admission &&
        ((location, frame) => admission.beforeLoad(location, parentValue<L, P>(parent, frame))),
      false,
      key,
    );
export const define = <L>() => ({
  /** Select once per visit. Both structural identity and the loader use exactly that projection. */
  fromDeps: projected<L>(),
  /** Build a fresh route-owned Effect Layer after admission. Descendants may
   * use its services normally; the provider's public frame value stays void. */
  provide: <
    P extends Segment<L, unknown, unknown> | undefined,
    const D,
    S,
    R,
    G = never,
    const Id extends string = string,
    PR = never,
  >(
    parent: P & (Erased<L, PR> | undefined),
    id: Id,
    definition: {
      readonly deps: (location: L) => CheckedDeps<D>;

      readonly beforeLoad?: (
        location: L,
        parent: ParentValue<L, P>,
      ) => Effect.Effect<void, RouteIssue, G | Scope.Scope>;
    } & (
      | {
          readonly ownership: "snapshot";
          readonly layer: (
            deps: NoInfer<Captured<D>>,
            parent: ParentValue<L, P>,
          ) => Layer.Layer<S, RouteIssue, R>;
        }
      | {
          readonly ownership?: undefined;
          readonly layer: (
            deps: NoInfer<D>,
            parent: ParentValue<L, P>,
          ) => Layer.Layer<S, RouteIssue, R>;
        }
    ),
  ) => {
    const check = definition.beforeLoad;
    return segment<L, P, Effect.Success<typeof Effect.void>, R, G, Id, S, PR>(
      parent,
      id,
      (location) => {
        const deps = definition.deps(location);
        if (definition.ownership === "snapshot") {
          const { key, read } = capture<D>(deps);
          return {
            key,
            load: (frame: Frame | undefined) =>
              Effect.map(
                Layer.build(
                  Layer.fresh(definition.layer(read(), parentValue<L, P>(parent, frame))),
                ),
                (additional) => ({ value: undefined, additional }),
              ),
          };
        }
        return {
          key: dependencyKey(deps),
          load: (frame: Frame | undefined) =>
            Effect.map(
              Layer.build(Layer.fresh(definition.layer(deps, parentValue<L, P>(parent, frame)))),
              (additional) => ({ value: undefined, additional }),
            ),
        };
      },
      check && ((location, frame) => check(location, parentValue<L, P>(parent, frame))),
      false,
    );
  },
  /** Opt in to independent critical reads. An ordered edge or another admission check
   * is a barrier. No parent value is available to this read or its optional check. */
  independent: <
    P extends Segment<L, unknown, unknown> | undefined,
    const D,
    A,
    R,
    G = never,
    const Id extends string = string,
    PR = never,
  >(
    parent: P & (Erased<L, PR> | undefined),
    id: Id,
    definition: {
      readonly deps: (location: L) => CheckedDeps<D>;

      readonly beforeLoad?: (location: L) => Effect.Effect<void, RouteIssue, G | Scope.Scope>;
    } & (
      | {
          readonly ownership: "snapshot";
          readonly load: (
            deps: NoInfer<Captured<D>>,
          ) => Effect.Effect<A, RouteIssue, R | Scope.Scope>;
        }
      | {
          readonly ownership?: undefined;
          readonly load: (deps: NoInfer<D>) => Effect.Effect<A, RouteIssue, R | Scope.Scope>;
        }
    ),
  ) => {
    const check = definition.beforeLoad;
    return segment<L, P, A, R, G, Id, never, PR>(
      parent,
      id,
      (location) => {
        const deps = definition.deps(location);
        if (definition.ownership === "snapshot") {
          const { key, read } = capture<D>(deps);
          return { key, load: () => Effect.map(definition.load(read()), ordinary) };
        }
        return {
          key: dependencyKey(deps),
          load: () => Effect.map(definition.load(deps), ordinary),
        };
      },
      check && ((location) => check(location)),
      true,
    );
  },
  root: <A, R, G = never, const Id extends string = string>(
    id: Id,
    key: (location: L) => string,
    load: Load<L, undefined, A, R>,
    admission?: Admission<L, undefined, G>,
  ) =>
    segment<L, undefined, A, R, G, Id>(
      undefined,
      id,
      (location, selectedKey) => ({
        key: selectedKey === undefined ? key(location) : selectedKey(),
        load: () => Effect.map(load(location, undefined), ordinary),
      }),
      admission && ((location) => admission.beforeLoad(location, undefined)),
      false,
      key,
    ),
  child: children<L>(),
});
export type Boundary =
  | { readonly _tag: "Ready" }
  | { readonly _tag: "Pending"; readonly segment: string; readonly indicator?: "waiting" | "shown" }
  | { readonly _tag: "Failed"; readonly segment: string; readonly issue: RouteIssue };
export interface Snapshot<L> {
  readonly location: L;
  /** Only admitted frames from the active branch, including retained ancestors. */
  readonly frames: readonly Frame[];
  readonly boundary: Boundary;
}
interface Live<R> extends Committed {
  readonly node: Erased<never, R>;
  readonly scope: Scope.Closeable;
}
const awaitBorrowedWork = <A, E, R>(
  work: Effect.Effect<Exit.Exit<A, E>, never, R>,
  scope: Scope.Scope | undefined,
) =>
  scope === undefined
    ? work
    : Effect.acquireUseRelease(
        Effect.forkIn(work, scope, { startImmediately: true, uninterruptible: false }),
        (fiber) =>
          Fiber.await(fiber).pipe(
            Effect.map((exit) => (Exit.isSuccess(exit) ? exit.value : Exit.failCause(exit.cause))),
          ),
        Fiber.interrupt,
      );
/** Only for scopes the driver is explicitly retiring, never whole-app failure handling.
 * @internal
 */
export const closeRetiredScope = <A, E>(scope: Scope.Closeable, exit: Exit.Exit<A, E>) =>
  Scope.close(scope, exit).pipe(
    Effect.catchCause((cause) => {
      if (!Cause.hasDies(cause)) {
        return Effect.failCause(cause);
      }
      const log = Effect.logError("Route resource finalizer defect", cause);
      return Cause.hasInterrupts(cause) ? log.pipe(Effect.andThen(Effect.failCause(cause))) : log;
    }),
  );
const scopedGuard = <R>(work: Effect.Effect<void, RouteIssue, R>) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* evaluateGuard() {
      const scope = yield* Scope.make();
      const verdict = yield* Effect.exit(restore(Scope.provide(work, scope)));
      const closed = yield* Effect.exit(Scope.close(scope, verdict));
      if (Exit.isFailure(closed)) {
        const defect = Cause.hasDies(closed.cause);
        if (defect) {
          yield* Effect.logError("Route guard finalizer defect", closed.cause);
        }
        if (!defect || Cause.hasInterrupts(closed.cause)) {
          return yield* Effect.failCause(closed.cause);
        }
        if (Exit.isSuccess(verdict)) {
          return yield* Effect.fail(unavailable("Route failed unexpectedly."));
        }
      }
      if (Exit.isFailure(verdict)) {
        return yield* Effect.failCause(verdict.cause);
      }
      return yield* Effect.void;
    }),
  );
export const lineage = <L, R>(leaf: Erased<L, R>, location: L) => {
  const result: Bound<R>[] = [];
  const names = new Set<string>();
  for (let cursor: Erased<L, R> | undefined = leaf; cursor; cursor = cursor.parent) {
    const node = cursor;
    if (typeof node[prepare] !== "function") {
      throw new RouteConfigurationError("Incompatible route definition");
    }
    if (!node.id || names.has(node.id)) {
      throw new RouteConfigurationError(`Empty or repeated route ID: ${node.id}`);
    }
    result.unshift({
      node,
      id: node.id,
      plan: () => node[prepare](location, node, () => node.key(location)),
    });
    names.add(node.id);
  }
  return result;
};
const traced = <A, E, R>(
  name: "route.attempt" | "route.guard" | "route.load",
  attrs: Record<string, unknown>,
  task: Effect.Effect<A, E, R>,
  finish?: (s: Tracer.Span, exit: Exit.Exit<unknown, unknown>) => void,
) =>
  Effect.acquireUseRelease(
    Effect.makeSpan(name, { attributes: attrs }),
    (span) => Effect.withParentSpan(task, span, { captureStackTrace: false }),
    (span, exit) => {
      const complete = (t: bigint) => {
        if (finish) {
          finish(span, exit);
        } else {
          let outcome = "success";
          if (Exit.isFailure(exit)) {
            outcome = Cause.hasInterruptsOnly(exit.cause) ? "interrupted" : "failed";
          }
          span.attribute("route.outcome", outcome);
        }
        span.end(t, Exit.void);
      };
      return Clock.currentTimeNanos.pipe(Effect.map(complete));
    },
  );
export interface ResolveOptions {
  /** Delay only a visual cue. Pending withdrawal is immediate and Ready is never held. */
  readonly pendingAfter?: Duration.Input;
  /** Opt in to standard Effect spans with structural attributes only. */
  readonly trace?: boolean;
  /** Default: emit the nearest admitted prefix at each pending boundary. */
  readonly pending?: "progressive" | "first";
}
export interface RouteRequest<L> {
  readonly location: L;
  /** Explicit revalidation discards this segment and its descendants only. */
  readonly invalidateFrom?: string;
}
const independentEnd = <R>(
  nodes: readonly Erased<never, R>[],
  plans: readonly Prepared<R>[],
  start: number,
) => {
  let end = start + 1;
  if (nodes[start]?.[independentRead] === true) {
    while (end < nodes.length && nodes[end]?.[independentRead] === true && !plans[end]?.check) {
      end += 1;
    }
  }
  return end;
};
const requiredAt = <T>(items: readonly T[], index: number) => {
  const item = items[index];
  if (item === undefined) {
    throw new RouteConfigurationError("Incomplete route branch");
  }
  return item;
};
const visitTrigger = (from: string | undefined) => (from === undefined ? "visit" : "invalidate");
const reuseReason = (
  previous: object | undefined,
  next: { readonly id: string } | undefined,
  invalid: string | undefined,
) => {
  if (next === undefined) {
    return "retained" as const;
  }
  if (previous === undefined) {
    return "unloaded" as const;
  }
  if (previous !== next) {
    return "definition" as const;
  }
  return next.id === invalid ? ("invalidate" as const) : ("data-key" as const);
};
/** Internal branch driver. An exit is a real transition in the same cancellation domain. */
export const resolveLifecycle = <L, E, R0, R, Outside, Input extends RouteRequest<L>, Output>(
  requests: Stream.Stream<Input | { readonly outside: Outside }, E, R0>,
  select: RouteSelector<L, R>,
  options: ResolveOptions,
  project: (snapshot: Snapshot<L>, request: Input) => Output,
  selected?: (request: Input, branch: readonly { readonly id: string }[]) => string | undefined,
) => {
  const lifecycle: Stream.Stream<Output | Outside, E, R0 | R> = Stream.unwrap(
    Effect.gen(function* subscribe() {
      const owner = yield* Effect.scope;
      const delay =
        options.pendingAfter === undefined
          ? undefined
          : Duration.fromInputUnsafe(options.pendingAfter);
      if (delay && (!Duration.isFinite(delay) || Duration.toMillis(delay) < 0)) {
        throw new RouteConfigurationError("Expected a finite nonnegative pending delay");
      }
      const reserveLease = () =>
        Effect.acquireRelease(
          Effect.map(Scope.fork(owner), (scope) => ({
            scope,
            committed: false,
          })),
          (lease, exit) => (lease.committed ? Effect.void : closeRetiredScope(lease.scope, exit)),
        );
      const wait = delay && !Duration.isZero(delay) ? delay : undefined;
      const active: Live<R>[] = [];
      const known = new Map<string, Erased<never, R>>();
      let epoch = 0;
      const retireFrom = (i: number) =>
        Effect.uninterruptible(
          Effect.suspend(() =>
            Effect.forEach(
              active.splice(i).toReversed(),
              (x) => closeRetiredScope(x.scope, Exit.void),
              { discard: true },
            ),
          ),
        );
      const inputs = requests.pipe(Stream.map((input) => ({ ...input, epoch: (epoch += 1) })));
      return inputs.pipe(
        Stream.switchMap(
          (input) =>
            Stream.callback<Output | Outside, never, R>((queue) => {
              let disposition = "abandoned";
              let retained = 0;
              let reuseStop:
                | "unloaded"
                | "definition"
                | "data-key"
                | "invalidate"
                | "retained"
                | undefined;
              const drive = Effect.gen(function* runVisit() {
                if ("outside" in input) {
                  yield* Effect.uninterruptible(
                    Effect.gen(function* leaveBranch() {
                      if (input.epoch === epoch) {
                        disposition = "outside";
                        Queue.offerUnsafe(queue, input.outside);
                      }
                      if (active.length) {
                        yield* retireFrom(0);
                      }
                    }),
                  );
                  return;
                }
                const { location, epoch: mine } = input;
                const isCurrent = () => mine === epoch;
                const invalidation = (value: string | undefined) => value ?? input.invalidateFrom;
                const choice = select(location);
                if (selectedLocation in choice && !Object.is(choice[selectedLocation], location)) {
                  yield* Effect.die(
                    new RouteConfigurationError("Selection belongs to a different route location"),
                  );
                }
                const bound =
                  selectedLocation in choice
                    ? choice[selectedSegment]()
                    : lineage(choice, location);
                const branch = bound.map((entry) => entry.node);
                for (const node of branch) {
                  const existing = known.get(node.id);
                  if (existing && existing !== node) {
                    throw new RouteConfigurationError(
                      `Route ID used by two definitions: ${node.id}`,
                    );
                  }
                  known.set(node.id, node);
                }
                const invalid = invalidation(selected?.(input, branch));
                const plans = bound.map((entry) => entry.plan());
                const keyOf = (i: number) => requiredAt(plans, i).key;
                let common = 0;
                while (
                  common < branch.length &&
                  branch[common]?.id !== invalid &&
                  active[common]?.node === branch[common] &&
                  active[common]?.frame.key === keyOf(common)
                ) {
                  common += 1;
                }
                retained = common;
                if (options.trace === true) {
                  const previous = active[common];
                  const next = branch[common];
                  reuseStop = reuseReason(previous?.node, next, invalid);
                }
                const frameList = (visible: number) =>
                  Object.freeze(active.slice(0, visible).map((s) => s.frame));
                const publish = (boundary: Boundary, visible = active.length) =>
                  Effect.sync(() => {
                    if (mine === epoch) {
                      if (boundary._tag === "Failed") {
                        disposition = "failed";
                      } else if (boundary._tag === "Ready") {
                        disposition = "ready";
                      }
                      Queue.offerUnsafe(
                        queue,
                        project({ location, frames: frameList(visible), boundary }, input),
                      );
                    }
                  });
                let emit: (
                  boundary: Boundary,
                  visible?: number,
                ) => Effect.Effect<void, never, Scope.Scope> = publish;
                if (wait) {
                  let latest: (() => void) | undefined;
                  let shown = false;
                  let started = false;
                  emit = (boundary, visible = active.length) => {
                    if (boundary._tag !== "Pending") {
                      latest = undefined;
                      return publish(boundary, visible);
                    }
                    return Effect.gen(function* emitPending() {
                      if (mine !== epoch) {
                        return;
                      }
                      const frames = frameList(visible);
                      const post = (indicator: "waiting" | "shown") => {
                        if (mine === epoch) {
                          Queue.offerUnsafe(
                            queue,
                            project(
                              { location, frames, boundary: { ...boundary, indicator } },
                              input,
                            ),
                          );
                        }
                      };
                      latest = () => {
                        post("shown");
                      };
                      post(shown ? "shown" : "waiting");
                      if (!started) {
                        started = true;
                        yield* Effect.forkScoped(
                          Effect.sleep(wait).pipe(
                            Effect.andThen(
                              Effect.sync(() => {
                                shown = true;
                                latest?.();
                              }),
                            ),
                          ),
                          { startImmediately: true },
                        );
                      }
                    });
                  };
                }
                const fail = (cause: Cause.Cause<RouteIssue>, id: string) =>
                  Effect.gen(function* reportIssue() {
                    if (mine !== epoch) {
                      return;
                    }
                    if (Cause.hasInterruptsOnly(cause)) {
                      yield* emit({
                        _tag: "Failed",
                        segment: id,
                        issue: unavailable("Route read was interrupted."),
                      });
                      return;
                    }
                    const issue = Cause.findErrorOption(cause);
                    if (Option.isNone(issue)) {
                      yield* Effect.logError("Route lifecycle defect", cause);
                    }
                    yield* emit({
                      _tag: "Failed",
                      segment: id,
                      issue: Option.getOrElse(issue, () =>
                        unavailable("Route failed unexpectedly."),
                      ),
                    });
                  });
                const admit = function* admit(
                  i: number,
                  node: Erased<never, R>,
                  check: NonNullable<Prepared<R>["check"]>,
                  prefix: Live<R> | undefined,
                ) {
                  const checkEffect = scopedGuard(
                    Effect.suspend(() => check(prefix?.frame, prefix?.services ?? Context.empty())),
                  );
                  const verdict = yield* awaitBorrowedWork(
                    Effect.exit(
                      options.trace === true
                        ? traced("route.guard", { "route.depth": i }, checkEffect)
                        : checkEffect,
                    ),
                    prefix?.scope,
                  );
                  if (Exit.isFailure(verdict)) {
                    if (mine === epoch) {
                      yield* retireFrom(i);
                      yield* fail(verdict.cause, node.id);
                    }
                    return false;
                  }
                  return mine === epoch;
                };
                const enterBranch = function* enterBranch() {
                  let first = 0;
                  while (first < common && !requiredAt(plans, first).check) {
                    first += 1;
                  }
                  if (first < branch.length) {
                    yield* emit({ _tag: "Pending", segment: requiredAt(branch, first).id }, first);
                  } else if (common < active.length) {
                    yield* emit(
                      { _tag: "Pending", segment: requiredAt(branch, common - 1).id },
                      common,
                    );
                  }
                  if (common < active.length) {
                    yield* retireFrom(common);
                  }
                  const visitFrames = function* visitFrames() {
                    for (let i = first; i < branch.length; i += 1) {
                      const node = requiredAt(branch, i);

                      const plan = requiredAt(plans, i);
                      const { check } = plan;
                      if (i < common && !check) {
                        continue;
                      }
                      if (i !== first && options.pending !== "first") {
                        yield* emit({ _tag: "Pending", segment: node.id }, i);
                      }
                      const prefix = active[i - 1];
                      const parent = prefix?.frame;
                      const services = prefix?.services ?? Context.empty();
                      if (check && !(yield* admit(i, node, check, prefix))) {
                        return;
                      }
                      if (i < common) {
                        continue;
                      }
                      const end = independentEnd(branch, plans, i);
                      if (end > i + 1) {
                        const group = branch.slice(i, end);
                        const start = i;
                        const groupWork = Effect.exit(
                          Effect.scoped(
                            Effect.gen(function* acquireGroup() {
                              const leases = yield* Effect.forEach(reserveLease)(group);
                              const loadPart = (part: Erased<never, R>, j: number) => {
                                const p = requiredAt(plans, start + j);
                                const work = Effect.suspend(() => p.load(undefined, services)).pipe(
                                  Scope.provide(requiredAt(leases, j).scope),
                                );
                                return (
                                  options.trace === true
                                    ? traced(
                                        "route.load",
                                        { "route.depth": start + j, "route.group": group.length },
                                        work,
                                      )
                                    : work
                                ).pipe(
                                  Effect.catchCause((cause) => Effect.fail({ id: part.id, cause })),
                                );
                              };
                              const values = yield* Effect.forEach(group, loadPart, {
                                concurrency: "unbounded",
                              });
                              if (!isCurrent()) {
                                return;
                              }
                              for (let j = 0; j < group.length; j += 1) {
                                const part = requiredAt(group, j);
                                const lease = requiredAt(leases, j);
                                active.push({
                                  node: part,
                                  scope: lease.scope,
                                  ...requiredAt(values, j),
                                });
                                lease.committed = true;
                              }
                            }),
                          ),
                        );
                        const outcome = yield* awaitBorrowedWork(groupWork, prefix?.scope);
                        if (Exit.isFailure(outcome)) {
                          const failed = Cause.findErrorOption(outcome.cause);
                          yield* Option.isSome(failed)
                            ? fail(failed.value.cause, failed.value.id)
                            : fail(
                                outcome.cause.pipe(
                                  Cause.map((f) =>
                                    unavailable(`Unexpected critical group failure at ${f.id}`),
                                  ),
                                ),
                                node.id,
                              );
                        }
                        if (!isCurrent()) {
                          return;
                        }
                        i = end - 1;
                        continue;
                      }
                      const depth = i;
                      const loadFrame = Effect.uninterruptibleMask((restore) =>
                        Effect.gen(function* acquireFrame() {
                          const scope = yield* Scope.fork(owner);
                          const work = Effect.suspend(() => plan.load(parent, services)).pipe(
                            Scope.provide(scope),
                          );
                          const outcome = yield* Effect.exit(
                            restore(
                              options.trace === true
                                ? traced(
                                    "route.load",
                                    { "route.depth": depth, "route.group": 1 },
                                    work,
                                  )
                                : work,
                            ),
                          );
                          if (Exit.isSuccess(outcome) && isCurrent()) {
                            active.push({ node, scope, ...outcome.value });
                          } else {
                            yield* closeRetiredScope(scope, outcome);
                          }
                          return outcome;
                        }),
                      );
                      const result = yield* awaitBorrowedWork(loadFrame, prefix?.scope);
                      if (Exit.isFailure(result)) {
                        yield* fail(result.cause, node.id);
                        return;
                      }
                      if (mine !== epoch) {
                        return;
                      }
                    }
                    yield* emit({ _tag: "Ready" });
                  };
                  yield* visitFrames();
                };
                yield* enterBranch();
              });
              const attempt =
                options.trace === true
                  ? traced(
                      "route.attempt",
                      {
                        "route.trigger":
                          "outside" in input ? "outside" : visitTrigger(input.invalidateFrom),
                      },
                      drive,
                      (span, exit) => {
                        span.attribute("route.retained", retained);
                        if (reuseStop !== undefined) {
                          span.attribute("route.reuse-stop", reuseStop);
                        }
                        span.attribute(
                          "route.outcome",
                          Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
                            ? "defect"
                            : disposition,
                        );
                      },
                    )
                  : drive;
              return attempt.pipe(
                Effect.onExit((exit) =>
                  Effect.sync(() => {
                    if (Exit.isSuccess(exit)) {
                      Queue.endUnsafe(queue);
                    } else {
                      Queue.failCauseUnsafe(queue, exit.cause);
                    }
                  }),
                ),
              );
            }),
          { bufferSize: 1 },
        ),
      );
    }),
  );
  return lifecycle;
};
export function resolveRequests<L, E, R0, C extends RouteChoice<L>>(
  requests: Stream.Stream<RouteRequest<L>, E, R0>,
  select: (location: L) => C,
  options?: ResolveOptions,
): Stream.Stream<Snapshot<L>, E, R0 | SelectedServices<C>>;
export function resolveRequests<L, E, R0, R>(
  requests: Stream.Stream<RouteRequest<L>, E, R0>,
  select: RouteSelector<L, R>,
  options?: ResolveOptions,
): Stream.Stream<Snapshot<L>, E, R0 | R>;
export function resolveRequests<L, E, R0, R>(
  requests: Stream.Stream<RouteRequest<L>, E, R0>,
  select: RouteSelector<L, R>,
  options: ResolveOptions = {},
) {
  const visits = requests.pipe(
    Stream.map(({ location, invalidateFrom }) =>
      invalidateFrom === undefined ? { location } : { location, invalidateFrom },
    ),
  );
  return resolveLifecycle<L, E, R0, R, never, RouteRequest<L>, Snapshot<L>>(
    visits,
    select,
    options,
    (s) => s,
  );
}
/**
 * Each subscriber owns one branch; no cross-navigation cache or mutable global.
 * switchMap interrupts abandoned loads. Scope keeps completed prefix frames
 * alive until they no longer match and disposes the stack inside-out.
 */
export function resolve<L, E, R0, C extends RouteChoice<L>>(
  locations: Stream.Stream<L, E, R0>,
  select: (location: L) => C,
  options?: ResolveOptions,
): Stream.Stream<Snapshot<L>, E, R0 | SelectedServices<C>>;
export function resolve<L, E, R0, R>(
  locations: Stream.Stream<L, E, R0>,
  select: RouteSelector<L, R>,
  options?: ResolveOptions,
): Stream.Stream<Snapshot<L>, E, R0 | R>;
export function resolve<L, E, R0, R>(
  locations: Stream.Stream<L, E, R0>,
  select: RouteSelector<L, R>,
  options: ResolveOptions = {},
) {
  return resolveRequests(locations.pipe(Stream.map((location) => ({ location }))), select, options);
}

import {
  Cause,
  ScopedCache,
  Duration,
  Effect,
  Exit,
  Fiber,
  Queue,
  RcMap,
  Scope,
  Stream,
} from "effect";

import { attachIntentEvents } from "./intent-events.js";
import type { IntentSignal } from "./intent-events.js";

/**
 * Share only public, idempotent reads. Keys must include every input affecting
 * the result (for example locale and revision). Never put session data,
 * guards, redirects or writes here. Both callers use the same read owner.
 */
export const makePublicRead = <Key, A, E, R>(
  lookup: (key: Key) => Effect.Effect<A, E, R>,
  options: { readonly capacity?: number; readonly freshFor?: Duration.Input } = {},
) =>
  Effect.gen(function* openPublicRead() {
    const capacity = options.capacity ?? 64;
    const freshness = Duration.fromInputUnsafe(options.freshFor ?? "0 millis");
    if (
      !Number.isSafeInteger(capacity) ||
      capacity < 1 ||
      !Duration.isFinite(freshness) ||
      Duration.toMillis(freshness) < 0
    ) {
      throw new RangeError("Expected finite freshness and a positive integer capacity");
    }
    const owner = yield* Effect.scope;

    const reads: RcMap.RcMap<Key, A, E> = yield* RcMap.make({
      lookup: (key: Key) =>
        Effect.gen(function* startLookup() {
          const flight = yield* Effect.scope;
          return yield* Effect.suspend(() => lookup(key)).pipe(
            Effect.onError((cause) =>
              flight.state._tag === "Closed" || Cause.hasInterrupts(cause)
                ? Effect.void
                : RcMap.invalidate(reads, key).pipe(
                    Effect.andThen(ScopedCache.invalidate(cache, key)),
                  ),
            ),
          );
        }),
    });
    const releaseRetained = (lease: Scope.Closeable) =>
      Effect.suspend(() => {
        const close = Scope.close(lease, Exit.void);
        if (owner.state._tag === "Closed") {
          return close;
        }
        return close.pipe(
          Effect.ignoreCause({ log: "Unhandled", message: "Unhandled error retiring public read" }),
          Effect.forkIn(owner, { startImmediately: true, uninterruptible: true }),
          Effect.asVoid,
        );
      });
    const cache = yield* ScopedCache.makeWith({
      lookup: (key: Key) =>
        Effect.scope.pipe(
          Effect.flatMap((entry) =>
            Effect.acquireUseRelease(
              Scope.fork(owner),
              (lease) =>
                Effect.flatMap(
                  Effect.forkIn(Scope.provide(RcMap.get(reads, key), lease), lease, {
                    startImmediately: true,
                  }),
                  Fiber.join,
                ),
              (lease, exit) =>
                Exit.isSuccess(exit)
                  ? Scope.addFinalizer(entry, releaseRetained(lease))
                  : Scope.close(lease, exit),
            ),
          ),
        ),
      capacity,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? freshness : Duration.zero),
    });
    const whileOwned = <B, F>(access: Effect.Effect<B, F>) =>
      Effect.suspend(() =>
        owner.state._tag === "Closed"
          ? Effect.interrupt
          : access.pipe(
              Effect.flatMap((value) =>
                owner.state._tag === "Closed" ? Effect.interrupt : Effect.succeed(value),
              ),
            ),
      );
    const read = (key: Key) => whileOwned(ScopedCache.get(cache, key));
    const readCached = (key: Key) => whileOwned(ScopedCache.getSuccess(cache, key));
    return { read, readCached, warm: (key: Key) => read(key).pipe(Effect.ignore) };
  });

/**
 * Opt one link into intent warming. Cancels an unstarted hover/focus timer,
 * but allows a started read to overlap the click. Closing the owner releases
 * the listeners and its participation in the read. Does not navigate or run
 * admission. Prefer native Router.prefetch for existing Effect UI Queries.
 */
export const listenPublicIntent = <R>(
  link: HTMLAnchorElement,
  warm: Effect.Effect<void, never, R>,
  options: {
    readonly delay?: Duration.Input;
    /** Default true. Disable eager press reads in scroll-first lists; focus, hover and real navigation are unchanged. */
    readonly warmOnTouchStart?: boolean;
  } = {},
) =>
  Effect.gen(function* observeIntent() {
    const owner = yield* Effect.scope;
    let flight = false;
    const signals = Stream.callback<IntentSignal>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() =>
          attachIntentEvents(link, options.warmOnTouchStart !== false, (signal) => {
            Queue.offerUnsafe(queue, signal);
          }),
        ),
        (remove) => Effect.sync(remove),
      ),
    );
    yield* signals.pipe(
      Stream.switchMap((signal) =>
        signal === "stop"
          ? Stream.empty
          : Stream.fromEffect(
              Effect.gen(function* warmAfterIntent() {
                if (signal === "wait") {
                  yield* Effect.sleep(options.delay ?? "50 millis");
                }
                if (flight) {
                  return;
                }
                flight = true;
                yield* warm.pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      flight = false;
                    }),
                  ),
                  Effect.forkIn(owner),
                );
              }),
            ),
      ),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    );
  });

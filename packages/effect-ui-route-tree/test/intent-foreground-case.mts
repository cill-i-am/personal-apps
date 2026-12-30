import assert from "node:assert/strict";

import { Route, Router } from "@effect/ui";
import { Deferred, Effect, Exit, Fiber, Queue, Schema, Scope } from "effect";
import { define, data } from "effect-ui-route-tree";
import { shareSection } from "effect-ui-route-tree/effect-ui";
import { makePublicRead } from "effect-ui-route-tree/intent";

import { watchMatched } from "./scoped-session.mts";

type Subscribe = (
  target: EventTarget,
  warm: Effect.Effect<void>,
  options?: { delay: number },
) => Effect.Effect<void, never, Scope.Scope>;
const press = (link: EventTarget) =>
  link.dispatchEvent(
    Object.assign(new Event("pointerdown"), { pointerType: "touch", isPrimary: true }),
  );
const scenario = async <U extends Router.Routes>(
  listen: Subscribe,
  routes: U,
  initial: string,
  target: string,
  selectKey: (r: U["Type"]) => string,
  retiredKey: string,
  otherKey: string,
  foregroundKey: string,
) =>
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* activate() {
        const router = yield* Router.Router;

        const cleanupStarted = yield* Deferred.make<undefined>();
        const permitCleanup = yield* Deferred.make<undefined>();
        const foregroundStarted = yield* Deferred.make<undefined>();
        const starts: string[] = [];
        const guards: string[] = [];
        const d = define<U["Type"]>();
        const owner = d.root(
          "owner",
          () => "owner",
          () =>
            makePublicRead(
              (key: string) =>
                Effect.gen(function* acquire() {
                  starts.push(key);
                  yield* Effect.addFinalizer(() =>
                    Effect.gen(function* dispose() {
                      if (key === retiredKey) {
                        yield* Deferred.succeed(cleanupStarted, undefined);
                        yield* Deferred.await(permitCleanup);
                      }
                    }),
                  );
                  if (key === foregroundKey) {
                    yield* Deferred.succeed(foregroundStarted, undefined);
                  }
                  return `public:${key}`;
                }),
              { capacity: 2, freshFor: "1 minute" },
            ),
        );
        const detail = d.child(
          owner,
          "detail",
          (r) => selectKey(r),
          (r, cache) => cache.read(selectKey(r)),
          { beforeLoad: (r) => Effect.sync(() => guards.push(selectKey(r))) },
        );
        const section = yield* shareSection(routes, (r) => (r._tag === "Detail" ? detail : owner));
        const events = yield* watchMatched(section);
        const list = yield* Queue.take(events);
        const cache = data(list, owner);
        const first = new EventTarget();
        const second = new EventTarget();
        assert.ok(cache);
        const firstDone = yield* Deferred.make<undefined>();
        const secondDone = yield* Deferred.make<undefined>();
        yield* listen(
          first,
          cache
            .warm(retiredKey)
            .pipe(Effect.andThen(Deferred.succeed(firstDone, undefined)), Effect.asVoid),
        );
        yield* listen(
          second,
          cache
            .warm(otherKey)
            .pipe(Effect.andThen(Deferred.succeed(secondDone, undefined)), Effect.asVoid),
        );
        press(first);
        yield* Deferred.await(firstDone);
        press(second);
        yield* Deferred.await(secondDone);
        assert.deepEqual(starts, [retiredKey, otherKey]);
        assert.deepEqual(guards, []);
        yield* router.navigate(target);
        yield* Deferred.await(cleanupStarted);
        for (let i = 0; i < 20; i += 1) {
          yield* Effect.yieldNow;
        }
        const foregroundBeforeCleanup = yield* Deferred.isDone(foregroundStarted);
        yield* Deferred.succeed(permitCleanup, undefined);
        const detailSnapshot = yield* Queue.take(events);
        assert.equal(data(detailSnapshot, detail), `public:${foregroundKey}`);
        assert.deepEqual(guards, [foregroundKey]);
        assert.deepEqual(starts, [retiredKey, otherKey, foregroundKey]);
        return foregroundBeforeCleanup;
      }),
    ).pipe(Effect.provide(Router.memory({ routes, url: initial })), Effect.timeout("5 seconds")),
  );

export const catalog = async (listen: Subscribe) => {
  const routes = Route.union({
    List: Route.make("/catalog"),
    Detail: Route.make("/catalog/:record", { params: { record: Schema.String } }),
  });
  const ready = await scenario(
    listen,
    routes,
    "/catalog",
    "/catalog/current",
    (r) => {
      assert.equal(r._tag, "Detail");
      return r.params.record;
    },
    "previous",
    "neighbor",
    "current",
  );
  assert.equal(
    ready,
    true,
    "the current record must start before unrelated speculative disposal completes",
  );
};

export const archive = async (listen: Subscribe) => {
  const routes = Route.union({
    List: Route.make("/archive/:shelf", { params: { shelf: Schema.String } }),
    Detail: Route.make("/archive/:shelf/events", {
      params: { shelf: Schema.String },
      search: { edition: Schema.Int },
    }),
  });
  const ready = await scenario(
    listen,
    routes,
    "/archive/poetry",
    "/archive/poetry/events?edition=7",
    (r) => {
      assert.equal(r._tag, "Detail");
      return `${r.params.shelf}:${r.search.edition}`;
    },
    "poetry:1",
    "poetry:2",
    "poetry:7",
  );
  assert.equal(ready, true);
};

export const retirement = async (listen: Subscribe) => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* exercise() {
        const ready = yield* Queue.unbounded<string>();
        const finish = yield* Deferred.make<undefined>();
        const starts: string[] = [];
        const stops: string[] = [];
        const cache = yield* makePublicRead(
          (key: string) =>
            Effect.gen(function* read() {
              starts.push(key);
              yield* Effect.addFinalizer(() => Effect.sync(() => stops.push(key)));
              yield* Queue.offer(ready, key);
              yield* Deferred.await(finish);
              return key;
            }),
          { capacity: 1 },
        );
        const a = yield* Scope.make();
        const b = yield* Scope.make();
        const linkA = new EventTarget();
        const linkB = new EventTarget();
        yield* listen(linkA, cache.warm("a"), { delay: 0 }).pipe(Scope.provide(a));
        yield* listen(linkB, cache.warm("b"), { delay: 0 }).pipe(Scope.provide(b));
        press(linkA);
        assert.equal(yield* Queue.take(ready), "a");
        press(linkB);
        assert.equal(yield* Queue.take(ready), "b");
        const foreground = yield* cache
          .read("a")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Scope.close(a, Exit.void);
        yield* Scope.close(b, Exit.void);
        assert.deepEqual(stops, ["b"]);
        yield* Deferred.succeed(finish, undefined);
        assert.equal(yield* Fiber.join(foreground), "a");
        assert.deepEqual(starts, ["a", "b"]);
      }),
    ).pipe(Effect.timeout("3 seconds")),
  );
};

import { runScoped as run } from "./scoped-session.mts";
import assert from "node:assert/strict";
import test from "node:test";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { makePublicRead } from "effect-ui-route-tree/intent";

const drain = Effect.gen(function* yieldToCleanup() {
  for (let i = 0; i < 20; i += 1) {
    yield* Effect.yieldNow;
  }
});

await test("an expired key starts a fresh generation even while the old value is releasing", async () => {
  await run(
    Effect.gen(function* exercise() {
      const broken = yield* Deferred.make<undefined>();
      const permit = yield* Deferred.make<undefined>();
      const fresh = yield* Deferred.make<undefined>();
      const stops: number[] = [];
      let calls = 0;
      const cache = yield* makePublicRead((key: string) =>
        Effect.gen(function* readRecord() {
          calls += 1;
          const generation = calls;
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* releaseRecord() {
              if (generation === 1) {
                yield* Deferred.succeed(broken, undefined);
                yield* Deferred.await(permit);
              }
              stops.push(generation);
            }),
          );
          if (generation === 2) {
            yield* Deferred.succeed(fresh, undefined);
          }
          return `${key}:${generation}`;
        }),
      );
      assert.equal(yield* cache.read("same"), "same:1");
      const newer = yield* cache.read("same").pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(broken);
      yield* drain;
      const freshWhileOldReleases = yield* Deferred.isDone(fresh);
      yield* Deferred.succeed(permit, undefined);
      assert.equal(yield* Fiber.join(newer), "same:2");
      assert.equal(freshWhileOldReleases, true);
      assert.deepEqual(stops, [1]);
    }),
  );
});

await test("closing the cache owner joins an evicted value's already-running cleanup exactly once", async () => {
  await run(
    Effect.gen(function* exercise() {
      const owner = yield* Scope.make();
      const started = yield* Deferred.make<undefined>();
      const permit = yield* Deferred.make<undefined>();
      const closed = yield* Deferred.make<undefined>();
      const stopped: string[] = [];
      const cache = yield* makePublicRead(
        (key: string) =>
          Effect.gen(function* readRecord() {
            yield* Effect.addFinalizer(() =>
              Effect.gen(function* releaseRecord() {
                if (key === "old") {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(permit);
                }
                stopped.push(key);
              }),
            );
            return key;
          }),
        { capacity: 1, freshFor: "1 minute" },
      ).pipe(Scope.provide(owner));
      assert.equal(yield* cache.read("old"), "old");
      const next = yield* cache.read("new").pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(started);
      yield* drain;
      const closing = yield* Scope.close(owner, Exit.void).pipe(
        Effect.andThen(Deferred.succeed(closed, undefined)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* drain;
      const ownerClosedEarly = yield* Deferred.isDone(closed);
      yield* Deferred.succeed(permit, undefined);
      yield* Fiber.join(closing);
      yield* Fiber.await(next);
      assert.equal(ownerClosedEarly, false);
      assert.equal(stopped.filter((key: string) => key === "old").length, 1);
      assert.ok(stopped.includes("new"));
    }),
  );
});

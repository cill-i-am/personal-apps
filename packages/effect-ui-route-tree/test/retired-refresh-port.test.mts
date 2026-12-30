import { watchMatched } from "./scoped-session.mts";
import assert from "node:assert/strict";
import test from "node:test";
import { Route, Router } from "@effect/ui";
import { Deferred, Effect, Exit, Fiber, Option, Queue, Schema, Scope, Stream } from "effect";
import { data, define } from "effect-ui-route-tree";
import { shareRefreshableSection } from "effect-ui-route-tree/effect-ui";

const run = async (
  routes: Router.Routes,
  url: string,
  body: Effect.Effect<void, never, Scope.Scope | Router.Router>,
) => {
  await Effect.runPromise(
    Effect.scoped(body).pipe(
      Effect.provide(Router.memory({ routes, url })),
      Effect.timeout("3 seconds"),
    ),
  );
};
const options = { timeout: 500 };

await test("primary: the last detached observer rejects a refresh from its abandoned visit waiter", async () => {
  const routes = Route.union({ Detail: Route.make("/detail") });
  await run(
    routes,
    "/detail",
    Effect.gen(function* exercise() {
      const router = yield* Router.Router;
      const started = yield* Deferred.make<undefined>();

      let reads = 0;
      const leaf = define<typeof routes.Type>().root(
        "detail",
        () => "",
        () =>
          Effect.suspend(() => {
            reads += 1;
            return reads === 1
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed(reads);
          }),
      );
      const section = yield* shareRefreshableSection(routes, () => leaf);
      const watch = yield* Effect.forkScoped(Stream.runDrain(section.changes), {
        startImmediately: true,
      });
      yield* Deferred.await(started);
      const caller = yield* Effect.forkScoped(
        Effect.gen(function* submitRefresh() {
          const visit = yield* section.awaitVisit(router.location().seq, options);
          return [visit, yield* section.refresh(leaf.id, options)];
        }),
        { startImmediately: true },
      );
      yield* Fiber.interrupt(watch);
      assert.deepEqual(yield* Fiber.join(caller), ["Abandoned", "Rejected"]);
      assert.equal(reads, 1);
      assert.equal(yield* section.awaitVisit(router.location().seq, options), "Inactive");
      const ready = yield* watchMatched(section);
      assert.equal(data(yield* Queue.take(ready), leaf), 2);
      assert.equal(yield* section.refresh(leaf.id, options), "Ready");
      assert.equal(data(yield* Queue.take(ready), leaf), 3);
    }),
  );
});

await test("holdout: closing a scoped nested editor cannot reserve a refresh in its replacement owner", async () => {
  const routes = Route.union({
    Detail: Route.make("/projects/:id/detail", { params: { id: Schema.Int } }),
  });
  await run(
    routes,
    "/projects/41/detail",
    Effect.gen(function* exercise() {
      const router = yield* Router.Router;
      const started = yield* Deferred.make<undefined>();

      const owner = yield* Effect.scope;
      const opens: number[] = [];
      const closes: number[] = [];
      const reads: number[] = [];
      const d = define<typeof routes.Type>();
      const project = d.fromDeps(undefined, "project", {
        deps: (r) => r.params.id,
        load: (id) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              opens.push(id);
              return id;
            }),
            (n) =>
              Effect.sync(() => {
                closes.push(n);
              }),
          ),
      });
      const detail = d.child(
        project,
        "detail",
        () => "",
        (_, id) =>
          Effect.suspend(() => {
            reads.push(id);
            return id === 41
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed(id);
          }),
      );
      const section = yield* shareRefreshableSection(routes, () => detail);
      const watchScope = yield* Scope.fork(owner);
      yield* Scope.provide(
        Effect.forkScoped(Stream.runDrain(section.changes), { startImmediately: true }),
        watchScope,
      );
      yield* Deferred.await(started);
      const { seq } = router.location();
      const caller = yield* Effect.forkScoped(
        Effect.gen(function* submitRefresh() {
          const visit = yield* section.awaitVisit(seq, options);
          return [visit, yield* section.refresh([project.id, detail.id], options)];
        }),
        { startImmediately: true },
      );
      yield* Scope.close(watchScope, Exit.void);
      assert.deepEqual(yield* Fiber.join(caller), ["Abandoned", "Rejected"]);
      assert.deepEqual(reads, [41]);
      assert.deepEqual(closes, [41]);
      yield* router.navigate("/projects/42/detail");
      const ready = yield* watchMatched(section);
      assert.equal(data(yield* Queue.take(ready), detail), 42);
      assert.deepEqual(opens, [41, 42]);
      assert.deepEqual(reads, [41, 42]);
      assert.deepEqual(closes, [41]);
      assert.equal(yield* section.refresh(detail.id, options), "Ready");
      assert.equal(data(yield* Queue.take(ready), detail), 42);
      assert.deepEqual(reads, [41, 42, 42]);
    }),
  );
});

await test("negative: another subscriber still owns the live section and can refresh when the first detaches", async () => {
  const routes = Route.union({ Detail: Route.make("/detail") });
  await run(
    routes,
    "/detail",
    Effect.gen(function* exercise() {
      const router = yield* Router.Router;
      const started = yield* Deferred.make<undefined>();
      const permit = yield* Deferred.make<undefined>();
      let reads = 0;
      const detail = define<typeof routes.Type>().root(
        "detail",
        () => "",
        () =>
          Effect.gen(function* loadDetail() {
            reads += 1;
            if (reads === 1) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(permit);
            }
            return reads;
          }),
      );
      const section = yield* shareRefreshableSection(routes, () => detail);
      const first = yield* Effect.forkScoped(Stream.runDrain(section.changes), {
        startImmediately: true,
      });
      yield* Deferred.await(started);
      yield* Effect.forkScoped(Stream.runDrain(section.changes), { startImmediately: true });
      const caller = yield* Effect.forkScoped(
        Effect.gen(function* submitRefresh() {
          const visit = yield* section.awaitVisit(router.location().seq, options);
          const refreshed = yield* section.refresh(detail.id, options);
          return [visit, refreshed];
        }),
        { startImmediately: true },
      );
      yield* Fiber.interrupt(first);
      assert.equal(caller.pollUnsafe(), undefined);
      yield* Deferred.succeed(permit, undefined);
      assert.deepEqual(yield* Fiber.join(caller), ["Ready", "Ready"]);
      const current = Option.getOrThrow(yield* section.current);
      assert.equal(current._tag, "Matched");
      assert.equal(data(current.snapshot, detail), 2);
      assert.equal(reads, 2);
    }),
  );
});

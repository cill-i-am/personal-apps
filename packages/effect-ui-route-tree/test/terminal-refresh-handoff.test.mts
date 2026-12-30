import { watchMatched } from "./scoped-session.mts";
import type { Scope } from "effect";
import type { SectionSession } from "effect-ui-route-tree/effect-ui";
import assert from "node:assert/strict";
import test from "node:test";
import { Route, Router } from "@effect/ui";
import { Deferred, Effect, Option, Fiber, Queue, Schema } from "effect";
import { data, define, unavailable } from "effect-ui-route-tree";
import { shareRefreshableSection } from "effect-ui-route-tree/effect-ui";

const currentSnapshot = <L,>(section: SectionSession<L>) =>
  Effect.gen(function* inspect() {
    const current = Option.getOrThrow(yield* section.current);
    assert.equal(current._tag, "Matched");
    return current.snapshot;
  });
const options = { timeout: 1000 };
const run = async <A, E>(
  routes: Router.Routes,
  url: string,
  work: Effect.Effect<A, E, Scope.Scope | Router.Router>,
) =>
  await Effect.runPromise(
    Effect.scoped(work).pipe(
      Effect.provide(Router.memory({ routes, url })),
      Effect.timeout("3 seconds"),
    ),
  );

await test("a terminal visit waiter can submit the next refresh after the previous attempt settles", async () => {
  const routes = Route.union({ Detail: Route.make("/detail") });
  await run(
    routes,
    "/detail",
    Effect.gen(function* exercise() {
      const router = yield* Router.Router;
      const started = yield* Deferred.make<undefined>();
      const permit = yield* Deferred.make<undefined>();
      let reads = 0;
      const leaf = define<typeof routes.Type>().root(
        "detail",
        () => "",
        () =>
          Effect.gen(function* loadDetail() {
            reads += 1;
            const generation = reads;
            if (generation === 2) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(permit);
            }
            return generation;
          }),
      );
      const section = yield* shareRefreshableSection(routes, () => leaf);
      const ready = yield* watchMatched(section);
      assert.equal(data(yield* Queue.take(ready), leaf), 1);
      const first = yield* section
        .refresh(leaf.id, options)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(started);
      const waiter = yield* Effect.gen(function* awaitReceipt() {
        const visit = yield* section.awaitVisit(router.location().seq, options);
        return [visit, yield* section.refresh(leaf.id, options)];
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(permit, undefined);
      const result = yield* Fiber.join(waiter);
      assert.equal(yield* Fiber.join(first), "Ready");
      assert.deepEqual(result, ["Ready", "Ready"]);
      assert.equal(reads, 3);
      assert.equal(data(yield* currentSnapshot(section), leaf), 3);
    }),
  );
});

await test("holdout: a failed nested refresh wakes an editor that can immediately use the owning retry ticket", async () => {
  const routes = Route.union({
    Detail: Route.make("/projects/:id/activity", { params: { id: Schema.Int } }),
  });
  await run(
    routes,
    "/projects/41/activity",
    Effect.gen(function* exercise() {
      const router = yield* Router.Router;
      const started = yield* Deferred.make<undefined>();
      const permit = yield* Deferred.make<undefined>();
      const reads: number[] = [];
      const owners: number[] = [];
      const d = define<typeof routes.Type>();
      const project = d.fromDeps(undefined, "project", {
        deps: (r) => r.params.id,
        load: (id) =>
          Effect.sync(() => {
            owners.push(id);
            return id;
          }),
      });
      const activity = d.child(
        project,
        "activity",
        () => "activity",
        (_, id) =>
          Effect.gen(function* loadActivity() {
            reads.push(id);
            if (reads.length === 2) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(permit);
              return yield* Effect.fail(unavailable("Activity temporarily unavailable"));
            }
            return `activity:${id}:${reads.length}`;
          }),
      );
      const section = yield* shareRefreshableSection(routes, () => activity);
      const ready = yield* watchMatched(section);
      assert.equal(data(yield* Queue.take(ready), activity), "activity:41:1");
      const first = yield* section
        .refresh(activity.id, options)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(started);
      const waiter = yield* Effect.gen(function* awaitReceipt() {
        const visit = yield* section.awaitVisit(router.location().seq, options);
        const failed = yield* currentSnapshot(section);
        assert.equal(failed.boundary._tag, "Failed");
        assert.equal(failed.boundary.segment, "activity");
        assert.equal(data(failed, project), 41);
        return [visit, yield* section.refresh(failed.boundary.retry, options)];
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(permit, undefined);
      const result = yield* Fiber.join(waiter);
      assert.equal(yield* Fiber.join(first), "Failed");
      assert.deepEqual(result, ["Failed", "Ready"]);
      assert.equal(data(yield* currentSnapshot(section), activity), "activity:41:3");
      assert.deepEqual(reads, [41, 41, 41]);
      assert.deepEqual(owners, [41]);
    }),
  );
});

await test("negative: a refresh whose loader is still live retains the single caller reservation", async () => {
  const routes = Route.union({ Home: Route.make("/") });
  await run(
    routes,
    "/",
    Effect.gen(function* exercise() {
      const started = yield* Deferred.make<undefined>();
      const permit = yield* Deferred.make<undefined>();
      let reads = 0;
      const leaf = define<typeof routes.Type>().root(
        "home",
        () => "",
        () =>
          Effect.gen(function* loadDetail() {
            reads += 1;
            if (reads === 2) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(permit);
            }
            return reads;
          }),
      );
      const section = yield* shareRefreshableSection(routes, () => leaf);
      const ready = yield* watchMatched(section);
      yield* Queue.take(ready);
      const first = yield* section
        .refresh(leaf.id, options)
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(started);
      assert.equal(yield* section.refresh(leaf.id, options), "Rejected");
      assert.equal(reads, 2);
      yield* Deferred.succeed(permit, undefined);
      assert.equal(yield* Fiber.join(first), "Ready");
      assert.equal(yield* section.refresh(leaf.id, options), "Ready");
      assert.equal(reads, 3);
    }),
  );
});

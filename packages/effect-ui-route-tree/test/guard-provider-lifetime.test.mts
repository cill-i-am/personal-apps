import { runScoped as run, watchMatched } from "./scoped-session.mts";
import type { Snapshot } from "effect-ui-route-tree";
import assert from "node:assert/strict";
import test from "node:test";
import { Route, Router } from "@effect/ui";
import { Context, Deferred, Effect, Layer, Queue, Schema, Stream } from "effect";
import { data, define, forbidden, resolve, unavailable } from "effect-ui-route-tree";
import { shareRefreshableSection } from "effect-ui-route-tree/effect-ui";

const Service = Context.Service<{ r: string; open: boolean }>("test/GuardProvider");

await test("primary: abandoned admission drains its service-borrowing cleanup before the provider closes", async () => {
  await run(
    Effect.gen(function* exercise() {
      const events = yield* Queue.unbounded<string>();
      const settled = yield* Queue.unbounded<Snapshot<string>>();
      const started = yield* Deferred.make<undefined>();
      const closing = yield* Deferred.make<undefined>();
      const permit = yield* Deferred.make<undefined>();
      const used: boolean[] = [];
      const closed: string[] = [];
      const reads: string[] = [];
      const d = define<string>();
      const provider = d.provide(undefined, "provider", {
        deps: (r) => r,
        layer: (r) =>
          Layer.effect(
            Service,
            r === "B"
              ? Effect.fail(unavailable("Provider unavailable"))
              : Effect.acquireRelease(
                  Effect.sync(() => {
                    const lease = { r, open: true };
                    return lease;
                  }),
                  (lease) =>
                    Effect.sync(() => {
                      lease.open = false;
                      closed.push(lease.r);
                    }),
                ),
          ),
      });
      const child = d.fromDeps(provider, "detail", {
        deps: (r) => r,
        load: (r) => Effect.sync(() => reads.push(r)),
        beforeLoad: (r) =>
          Effect.gen(function* checkAdmission() {
            const lease = yield* Service;
            if (r !== "A") {
              return;
            }
            yield* Effect.addFinalizer(() =>
              Effect.gen(function* closeAdmission() {
                yield* Deferred.succeed(closing, undefined);
                yield* Deferred.await(permit);
                used.push(lease.open);
              }),
            );
            yield* Deferred.succeed(started, undefined);
            yield* Effect.never;
          }),
      });
      yield* resolve(Stream.fromQueue(events), () => child).pipe(
        Stream.filter((s) => s.boundary._tag !== "Pending"),
        Stream.runForEach((s) => Queue.offer(settled, s)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offer(events, "A");
      yield* Deferred.await(started);
      yield* Queue.offer(events, "B");
      yield* Deferred.await(closing);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(permit, undefined);
      const failed = yield* Queue.take(settled);
      assert.equal(failed.boundary._tag, "Failed");
      assert.deepEqual(
        [failed.location, failed.boundary._tag, failed.boundary.segment],
        ["B", "Failed", "provider"],
      );
      assert.deepEqual(used, [true]);
      assert.deepEqual(closed, ["A"]);
      assert.deepEqual(reads, []);
      yield* Queue.offer(events, "C");
      assert.deepEqual([(yield* Queue.take(settled)).location, reads], ["C", ["C"]]);
    }),
  );
});

await test("holdout: leaving a retained editor's pending admission keeps the parent record alive through cleanup", async () => {
  const params = { id: Schema.Int };
  const routes = Route.union({
    Preview: Route.make("/projects/:id/preview", { params }),
    Edit: Route.make("/projects/:id/edit", { params }),
  });
  await run(
    Effect.gen(function* exercise() {
      const router = yield* Router.Router;
      const entered = yield* Deferred.make<undefined>();
      const closing = yield* Deferred.make<undefined>();
      const permit = yield* Deferred.make<undefined>();
      const checked: boolean[] = [];
      const closed: number[] = [];
      const opened: number[] = [];
      const d = define<typeof routes.Type>();
      let editorReads = 0;
      const project = d.fromDeps(undefined, "project", {
        deps: (r) => r.params.id,
        load: (id) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              opened.push(id);
              return { id, open: true };
            }),
            (lease) =>
              Effect.sync(() => {
                lease.open = false;
                closed.push(lease.id);
              }),
          ),
      });
      const preview = d.child(
        project,
        "preview",
        () => "",
        (_, lease) => Effect.succeed(lease.id),
      );
      const edit = d.child(
        project,
        "editor",
        () => "",
        () =>
          Effect.sync(() => {
            editorReads += 1;
            return editorReads;
          }),
        {
          beforeLoad: (_, lease) =>
            Effect.gen(function* checkAdmission() {
              yield* Effect.addFinalizer(() =>
                Effect.gen(function* closeAdmission() {
                  yield* Deferred.succeed(closing, undefined);
                  yield* Deferred.await(permit);
                  checked.push(lease.open);
                }),
              );
              yield* Deferred.succeed(entered, undefined);
              yield* Effect.never;
            }),
        },
      );
      const section = yield* shareRefreshableSection(routes, (r) =>
        r._tag === "Preview" ? preview : edit,
      );
      const settled = yield* watchMatched(section, true);
      assert.equal(data(yield* Queue.take(settled), preview), 1);
      yield* router.navigate("/projects/1/edit");
      yield* Deferred.await(entered);
      yield* router.navigate("/projects/2/preview");
      yield* Deferred.await(closing);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(permit, undefined);
      const ready = yield* Queue.take(settled);
      assert.equal(ready.boundary._tag, "Ready");
      assert.equal(data(ready, preview), 2);
      assert.deepEqual(checked, [true]);
      assert.deepEqual(opened, [1, 2]);
      assert.deepEqual(closed, [1]);
      assert.equal(editorReads, 0);
    }).pipe(Effect.provide(Router.memory({ routes, url: "/projects/1/preview" }))),
  );
});

await test("negative: active denial keeps its typed issue and admitted prefix; later admission can recover", async () => {
  await run(
    Effect.gen(function* exercise() {
      const events = yield* Queue.unbounded<string>();
      const settled = yield* Queue.unbounded<Snapshot<string>>();
      const d = define<string>();
      let guardClosed = 0;
      let loads = 0;
      let opened = 0;
      let released = 0;
      const parent = d.root(
        "parent",
        () => "same",
        () =>
          Effect.acquireRelease(
            Effect.sync(() => {
              opened += 1;
              return { id: opened };
            }),
            () =>
              Effect.sync(() => {
                released += 1;
                return released;
              }),
          ),
      );
      const child = d.child(
        parent,
        "child",
        (r) => r,
        (_, lease) =>
          Effect.sync(() => {
            loads += 1;
            return lease.id;
          }),
        {
          beforeLoad: (r) =>
            Effect.gen(function* checkAdmission() {
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  guardClosed += 1;
                  return guardClosed;
                }),
              );
              if (r === "denied") {
                yield* Effect.fail(forbidden("Read denied"));
              }
            }),
        },
      );
      yield* resolve(Stream.fromQueue(events), () => child).pipe(
        Stream.filter((s) => s.boundary._tag !== "Pending"),
        Stream.runForEach((s) => Queue.offer(settled, s)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offer(events, "denied");
      const denied = yield* Queue.take(settled);
      assert.deepEqual(denied.boundary, {
        _tag: "Failed",
        segment: "child",
        issue: forbidden("Read denied"),
      });
      assert.equal(data(denied, parent)?.id, 1);
      assert.equal(data(denied, child), undefined);
      assert.deepEqual([opened, released, guardClosed, loads], [1, 0, 1, 0]);
      yield* Queue.offer(events, "allowed");
      const allowed = yield* Queue.take(settled);
      assert.equal(allowed.boundary._tag, "Ready");
      assert.equal(data(allowed, child), 1);
      assert.deepEqual([opened, released, guardClosed, loads], [1, 0, 2, 1]);
    }),
  );
});

import assert from "node:assert/strict";
import test from "node:test";
import { Cause, Deferred, Effect, Exit, Fiber, Queue, Scope, Stream } from "effect";
import { define, data } from "effect-ui-route-tree";
import { acquireRouteResult, withRouteResult } from "effect-ui-route-tree/server";
import { defer } from "effect-ui-route-tree/deferred";

const run = async <A, E>(work: Effect.Effect<A, E, Scope.Scope>) =>
  await Effect.runPromise(Effect.scoped(work).pipe(Effect.timeout("3 seconds")));
const timeout = { timeout: "2 seconds" } as const;

const trackedRoot = <L,>(
  tree: ReturnType<typeof define<L>>,
  name: string,
  key: (route: L) => string,
  live: Set<string>,
  closed: string[],
) =>
  tree.root(name, key, (route) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const id = key(route);
        live.add(id);
        return id;
      }),
      (id) =>
        Effect.sync(() => {
          live.delete(id);
          closed.push(id);
        }),
    ),
  );

await test("closing request A during a nested loader leaves the independent B render intact", async () => {
  await run(
    Effect.gen(function* independentRequests() {
      const started = yield* Queue.unbounded<string>();
      const live = new Set<string>();
      const closed: string[] = [];
      const rendered: string[] = [];
      const a = Promise.withResolvers<undefined>();
      const b = Promise.withResolvers<undefined>();
      const tree = define<{ project: string; document: string }>();
      const parent = trackedRoot(tree, "project", (x) => x.project, live, closed);
      const child = tree.child(
        parent,
        "document",
        (x) => x.document,
        (x, id) =>
          Effect.gen(function* loadChild() {
            yield* Queue.offer(started, id);
            yield* Effect.promise(async () => {
              await (id === "A" ? a.promise : b.promise);
            });
            assert.ok(live.has(id));
            return `${id}/${x.document}`;
          }),
      );
      const request = (project: string) =>
        withRouteResult(
          { project, document: "same" },
          () => child,
          timeout,
          (result) =>
            Effect.sync(() => {
              assert.equal(result._tag, "Ready");
              const value = data(result.snapshot, child);
              assert.ok(value !== undefined);
              rendered.push(value);
              return value;
            }),
        );
      const fa = yield* request("A").pipe(Effect.forkScoped);
      assert.equal(yield* Queue.take(started), "A");
      const fb = yield* request("B").pipe(Effect.forkScoped);
      assert.equal(yield* Queue.take(started), "B");
      yield* Fiber.interrupt(fa);
      assert.deepEqual([...live], ["B"]);
      assert.deepEqual(closed, ["A"]);
      a.resolve(undefined);
      b.resolve(undefined);
      assert.equal(yield* Fiber.join(fb), "B/same");
      assert.deepEqual(rendered, ["B/same"]);
      assert.deepEqual(closed, ["A", "B"]);
    }),
  );
});

await test("an admitted request's deferred panel retires without silencing another request", async () => {
  await run(
    Effect.gen(function* panelRetirement() {
      const ready = yield* Queue.unbounded<string>();
      const live = new Set<string>();
      const closed: string[] = [];
      const a = Promise.withResolvers<undefined>();
      const b = Promise.withResolvers<undefined>();
      const tree = define<string>();
      const parent = trackedRoot(tree, "workspace", (x) => x, live, closed);
      const child = tree.child(
        parent,
        "panel",
        (x) => x,
        (_, id) =>
          defer(
            Effect.gen(function* loadChild() {
              yield* Effect.promise(async () => {
                await (id === "A" ? a.promise : b.promise);
              });
              assert.ok(live.has(id));
              return id;
            }),
          ),
      );
      const read = (id: string) =>
        Effect.gen(function* readPanel() {
          const scope = yield* Scope.make();
          const result = yield* acquireRouteResult(id, () => child, timeout).pipe(
            Scope.provide(scope),
          );
          assert.equal(result._tag, "Ready");
          const panel = data(result.snapshot, child);
          assert.ok(panel);
          return { scope, panel };
        });
      const first = yield* read("A");
      const second = yield* read("B");
      const firstUpdates = yield* first.panel.changes.pipe(
        Stream.runForEach((s) => Queue.offer(ready, s._tag)),
        Effect.forkScoped({ startImmediately: true }),
      );
      assert.equal(yield* Queue.take(ready), "Initial");
      yield* Scope.close(first.scope, Exit.void);
      yield* Fiber.join(firstUpdates);
      assert.deepEqual(yield* Queue.clear(ready), []);
      assert.deepEqual([...live], ["B"]);
      a.resolve(undefined);
      b.resolve(undefined);
      assert.equal(yield* second.panel.await, "B");
      assert.deepEqual(yield* Stream.runCollect(first.panel.changes), []);
      assert.equal((yield* Stream.runCollect(second.panel.changes)).at(-1)?._tag, "Success");
      yield* Scope.close(second.scope, Exit.void);
      assert.deepEqual(closed, ["A", "B"]);
    }),
  );
});

await test("disconnect joins nested cleanup before releasing that request's borrowed parent", async () => {
  await run(
    Effect.gen(function* nestedDisconnect() {
      const entered = yield* Deferred.make<undefined>();
      const cleanup = yield* Deferred.make<undefined>();
      const unblock = yield* Deferred.make<undefined>();
      const closed: string[] = [];
      const live = new Set<string>();
      const tree = define<string>();
      const parent = trackedRoot(tree, "report", (id) => id, live, closed);
      const child = tree.child(
        parent,
        "document",
        (id) => id,
        (_, id) =>
          id === "B"
            ? Effect.succeed(id)
            : Effect.gen(function* loadChild() {
                yield* Effect.addFinalizer(() =>
                  Effect.gen(function* releaseChild() {
                    yield* Deferred.succeed(cleanup, undefined);
                    yield* Deferred.await(unblock);
                    assert.ok(
                      live.has(id),
                      "borrowed parent must still be usable during child cleanup",
                    );
                    closed.push(`child:${id}`);
                  }),
                );
                yield* Deferred.succeed(entered, undefined);
                return yield* Effect.never;
              }),
      );
      const request = (id: string) =>
        withRouteResult(
          id,
          () => child,
          timeout,
          (r) =>
            Effect.sync(() => {
              assert.equal(r._tag, "Ready");
              return data(r.snapshot, child);
            }),
        );
      const a = yield* request("A").pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      const cancellation = yield* Fiber.interrupt(a).pipe(Effect.forkScoped);
      yield* Deferred.await(cleanup);
      assert.ok(live.has("A"));
      assert.equal(yield* request("B"), "B");
      assert.deepEqual(closed, ["B"]);
      yield* Deferred.succeed(unblock, undefined);
      yield* Fiber.join(cancellation);
      assert.deepEqual(closed, ["B", "child:A", "A"]);
    }),
  );
});

const closeDuringAcquire = async (nested = false, keepRequestOpen = false) =>
  await run(
    Effect.gen(function* acquireBranch() {
      const lifecycle: string[] = [];
      const live = new Set<string>();
      const acquired = yield* Queue.unbounded<string>();
      const permit = yield* Deferred.make<undefined>();
      const tree = define<{ owner: string; record: string }>();
      const parent = tree.root(
        "owner",
        (r) => r.owner,
        (r) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              lifecycle.push(`open:${r.owner}`);
              live.add(r.owner);
              return r.owner;
            }),
            (id) =>
              Effect.sync(() => {
                lifecycle.push(`close:${id}`);
                live.delete(id);
              }),
          ),
      );
      const middle = tree.child(
        parent,
        "middle",
        (r) => r.record,
        (r, owner) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              lifecycle.push(`middle+${owner}`);
              return `${owner}/${r.record}`;
            }),
            () => Effect.sync(() => lifecycle.push(`middle-${owner}`)),
          ),
      );
      const child = tree.child(
        nested ? middle : parent,
        "child",
        (r) => r.record,
        (r, value) =>
          Effect.gen(function* loadChild() {
            yield* Effect.addFinalizer(() => Effect.sync(() => lifecycle.push(`child-${r.owner}`)));
            yield* Queue.offer(acquired, r.owner);
            if (r.owner === "A") {
              yield* Deferred.await(permit);
            }
            assert.ok(live.has(r.owner), "borrowed parent must still be live");
            return value;
          }),
      );
      const host = yield* Effect.scope;
      const scopeA = yield* Scope.fork(host);
      const scopeB = yield* Scope.fork(host);
      const request = (owner: string, scope: Scope.Scope) =>
        Scope.provide(
          acquireRouteResult({ owner, record: "same" }, () => child, timeout),
          scope,
        );
      const a = yield* request("A", scopeA).pipe(Effect.forkScoped({ startImmediately: true }));
      assert.equal(yield* Queue.take(acquired), "A");
      const b = yield* request("B", scopeB).pipe(Effect.forkScoped({ startImmediately: true }));
      assert.equal(yield* Queue.take(acquired), "B");
      const resultB = yield* Fiber.join(b);
      assert.equal(resultB._tag, "Ready");
      assert.equal(data(resultB.snapshot, child), nested ? "B/same" : "B");
      if (!keepRequestOpen) {
        yield* Scope.close(scopeA, Exit.void);
      }
      yield* Deferred.succeed(permit, undefined);
      if (keepRequestOpen) {
        return (yield* Fiber.join(a))._tag;
      }
      const resultA = yield* Fiber.await(a);
      assert.ok(Exit.isFailure(resultA), "canceled acquisition must not return a result");
      assert.ok(Cause.hasInterruptsOnly(resultA.cause));
      assert.deepEqual([...live], ["B"]);
      const retryScope = yield* Scope.fork(host);
      const retry = yield* request("A", retryScope);
      assert.equal(retry._tag, "Ready");
      assert.equal(data(retry.snapshot, child), nested ? "A/same" : "A");
      assert.deepEqual(
        [...live].toSorted((left, right) => left.localeCompare(right)),
        ["A", "B"],
      );
      yield* Scope.close(retryScope, Exit.void);
      assert.deepEqual([...live], ["B"]);
      yield* Scope.close(scopeB, Exit.void);
      assert.deepEqual([...live], []);
      return lifecycle;
    }),
  );

await test("closing only the supplied scope interrupts acquisition without caller cancellation and permits retry", async () => {
  assert.deepEqual(await closeDuringAcquire(), [
    "open:A",
    "open:B",
    "child-A",
    "close:A",
    "open:A",
    "child-A",
    "close:A",
    "child-B",
    "close:B",
  ]);
});

await test("holdout: explicit scope closure drains a three-level branch before retry", async () => {
  assert.deepEqual(await closeDuringAcquire(true), [
    "open:A",
    "middle+A",
    "open:B",
    "middle+B",
    "child-A",
    "middle-A",
    "close:A",
    "open:A",
    "middle+A",
    "child-A",
    "middle-A",
    "close:A",
    "child-B",
    "middle-B",
    "close:B",
  ]);
});

await test("negative: omitting request scope closure allows the pending result to become Ready", async () => {
  assert.equal(await closeDuringAcquire(false, true), "Ready");
});

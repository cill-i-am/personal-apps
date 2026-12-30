import { runScoped as run } from "./scoped-session.mts";
import type { Snapshot } from "effect-ui-route-tree";
import assert from "node:assert/strict";
import test from "node:test";
import { Context, Deferred, Effect, Layer, Queue, Stream } from "effect";
import { data, define, resolve, unavailable } from "effect-ui-route-tree";

const Service = Context.Service<{ r: string; open: boolean }>("test/ScopedProvider");
const Retained = Context.Service<{ number: number; open: boolean }>("test/RetainedProvider");

const abandon = async (group: boolean) => {
  await run(
    Effect.gen(function* exercise() {
      const events = yield* Queue.unbounded<string>();
      const settled = yield* Queue.unbounded<Snapshot<string>>();
      const started = yield* Queue.unbounded<string>();
      const closing = yield* Queue.unbounded<string>();
      const release = yield* Deferred.make<undefined>();
      const used: [string, boolean][] = [];
      const closed: string[] = [];
      const d = define<string>();
      const owner = d.provide(undefined, "provider", {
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
      const read = (name: string, r: string) =>
        Effect.gen(function* borrow() {
          const lease = yield* Service;
          if (r === "A") {
            yield* Effect.addFinalizer(() =>
              Effect.gen(function* releaseBorrow() {
                yield* Queue.offer(closing, name);
                yield* Deferred.await(release);
                used.push([name, lease.open]);
              }),
            );
            yield* Queue.offer(started, name);
            yield* Effect.never;
          }
          return `${name}:${lease.r}`;
        });
      const first = d.independent(owner, "first", {
        deps: (r) => r,
        load: (r) => read("first", r),
      });
      const leaf = group
        ? d.independent(first, "second", { deps: (r) => r, load: (r) => read("second", r) })
        : first;
      yield* resolve(Stream.fromQueue(events), () => leaf).pipe(
        Stream.filter((s) => s.boundary._tag !== "Pending"),
        Stream.runForEach((s) => Queue.offer(settled, s)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offer(events, "A");
      const began = [yield* Queue.take(started)];
      if (group) {
        began.push(yield* Queue.take(started));
      }
      assert.deepEqual(
        began.toSorted((a, b) => a.localeCompare(b)),
        group ? ["first", "second"] : ["first"],
      );
      yield* Queue.offer(events, "B");
      yield* Queue.take(closing);
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      const failure = yield* Queue.take(settled);
      assert.equal(failure.boundary._tag, "Failed");
      assert.deepEqual(
        [failure.location, failure.boundary._tag, failure.boundary.segment],
        ["B", "Failed", "provider"],
      );
      assert.deepEqual(
        used.toSorted((a, b) => a[0].localeCompare(b[0])),
        group
          ? [
              ["first", true],
              ["second", true],
            ]
          : [["first", true]],
      );
      assert.deepEqual(closed, ["A"]);
      yield* Queue.offer(events, "C");
      const ready = yield* Queue.take(settled);
      assert.deepEqual(
        [ready.location, ready.boundary._tag, data(ready, leaf)],
        ["C", "Ready", group ? "second:C" : "first:C"],
      );
    }),
  );
};

await test("primary: departing provider remains live through a pending independent client's cleanup", async () => {
  await abandon(false);
});
await test("holdout: an independent critical group drains both service borrowers before provider retirement", async () => {
  await abandon(true);
});

await test("negative: a failed independent child does not dispose its retained provider", async () => {
  await run(
    Effect.gen(function* exercise() {
      const events = yield* Queue.unbounded<string>();
      const settled = yield* Queue.unbounded<Snapshot<string>>();
      const d = define<string>();
      let closed = 0;
      let opened = 0;
      const parent = d.provide(undefined, "retain", {
        deps: () => "stable",
        layer: () =>
          Layer.effect(
            Retained,
            Effect.acquireRelease(
              Effect.sync(() => {
                opened += 1;
                const lease = { open: true, number: opened };
                return lease;
              }),
              (lease) =>
                Effect.sync(() => {
                  lease.open = false;
                  closed += 1;
                }),
            ),
          ),
      });
      const child = d.independent(parent, "optional", {
        deps: (r) => r,
        load: (r) =>
          Effect.gen(function* load() {
            const lease = yield* Retained;
            assert.equal(lease.open, true);
            if (r === "bad") {
              return yield* Effect.fail(unavailable("Detail not available"));
            }
            return lease.number;
          }),
      });
      yield* resolve(Stream.fromQueue(events), () => child).pipe(
        Stream.filter((s) => s.boundary._tag !== "Pending"),
        Stream.runForEach((s) => Queue.offer(settled, s)),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offer(events, "bad");
      const failed = yield* Queue.take(settled);
      assert.equal(failed.boundary._tag, "Failed");
      assert.deepEqual(
        [failed.boundary._tag, failed.boundary.segment, failed.frames.length],
        ["Failed", "optional", 1],
      );
      assert.deepEqual([opened, closed], [1, 0]);
      yield* Queue.offer(events, "good");
      const ready = yield* Queue.take(settled);
      assert.equal(ready.boundary._tag, "Ready");
      assert.equal(data(ready, child), 1);
      assert.deepEqual([opened, closed], [1, 0]);
    }),
  );
});

import assert from "node:assert/strict";
import test from "node:test";
import { Route, Router } from "@effect/ui";
import { Effect, Fiber, Queue, Stream, Option } from "effect";
import { define } from "effect-ui-route-tree";
import { shareRefreshableSection } from "effect-ui-route-tree/effect-ui";

import type { ObservedSnapshot } from "effect-ui-route-tree/effect-ui";

await test("passive visit waiters share a cell without owning route IO or one another's deadline", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* monitorRequest() {
        const R = Route.union({ Home: Route.make("/") });
        const received = yield* Queue.unbounded<boolean>();
        const gate = yield* Queue.unbounded<undefined>();
        let loads = 0;
        const leaf = define().root(
          "home",
          () => "home",
          () =>
            Effect.gen(function* acquireHome() {
              loads += 1;
              yield* Queue.offer(received, true);
              return yield* Queue.take(gate);
            }),
        );
        const s = yield* shareRefreshableSection(R, () => leaf);
        assert.equal(yield* s.awaitVisit(0, { timeout: 30 }), "Inactive");
        assert.equal(loads, 0);
        const owner = yield* Effect.forkScoped(Stream.runDrain(s.changes), {
          startImmediately: true,
        });
        yield* Queue.take(received);
        for (const [seq, t] of [
          [-2, 1],
          [0, Infinity],
          [Number.NaN, 20],
        ] as const) {
          assert.equal(yield* s.awaitVisit(seq, { timeout: t }), "Rejected");
        }
        assert.equal(yield* s.awaitVisit(10, { timeout: 1 }), "Abandoned");
        const long = yield* Effect.forkScoped(s.awaitVisit(0, { timeout: "1 second" }), {
          startImmediately: true,
        });
        const cancel = yield* Effect.forkScoped(s.awaitVisit(0, { timeout: "1 second" }), {
          startImmediately: true,
        });
        yield* Fiber.interrupt(cancel);
        assert.equal(yield* s.awaitVisit(0, { timeout: "12 millis" }), "TimedOut");
        assert.equal(loads, 1);
        yield* Queue.offer(gate, undefined);
        assert.equal(yield* Fiber.join(long), "Ready");
        yield* Fiber.interrupt(owner);
        assert.equal(yield* s.awaitVisit(0, { timeout: 10 }), "Inactive");
      }),
    ).pipe(
      Effect.provide(Router.memory({ routes: Route.union({ Home: Route.make("/") }), url: "/" })),
      Effect.timeout("2 seconds"),
    ),
  );
});

await test("an expired, undelivered request can't occupy the bounded slot of a new live caller", async () => {
  const { makeReceiptController } = await import("../dist/receipt.js");
  const { TestClock } = await import("effect/testing");
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* monitorRequest() {
        const controller = makeReceiptController();
        const port = yield* controller.connect(() => 1);
        const send = (command: string) =>
          Effect.forkScoped(controller.refresh(command, { timeout: 80 }), {
            startImmediately: true,
          });
        const abandoned = yield* send("old");
        yield* TestClock.adjust(80);
        assert.equal(yield* Fiber.join(abandoned), "TimedOut");
        const fresh = yield* send("new");
        assert.equal(yield* controller.refresh("duplicate", { timeout: 80 }), "Rejected");
        const queued = Option.getOrThrow(yield* Stream.runHead(port.requests));
        assert.equal(queued.command, "new");
        assert.ok(port.owns(queued));
        port.finish(queued, "Ready");
        assert.equal(yield* Fiber.join(fresh), "Ready");
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );
});

await test("a group refresh covers the shallowest selected segment once, independent of producer order", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* monitorRequest() {
        const R = Route.union({ View: Route.make("/") });
        const d = define();
        const received = yield* Queue.unbounded<ObservedSnapshot<typeof R.Type>>();
        let l = 0;
        let p = 0;
        const run = d.root(
          "run",
          () => "",
          () =>
            Effect.sync(() => {
              p += 1;
              return p;
            }),
        );
        const leaf = d.child(
          run,
          "leaf",
          () => "",
          () =>
            Effect.sync(() => {
              l += 1;
              return l;
            }),
        );
        const main = Effect.gen(function* confirmGroup() {
          const section = yield* shareRefreshableSection(R, () => leaf);
          yield* section.changes.pipe(
            Stream.filter((s) => s._tag === "Matched" && s.snapshot.boundary._tag === "Ready"),
            Stream.runForEach((s) =>
              s._tag === "Matched" ? Queue.offer(received, s.snapshot) : Effect.void,
            ),
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Queue.take(received);
          assert.equal(
            yield* section.refresh(["other", "leaf", "run", "leaf"], { timeout: 500 }),
            "Ready",
          );
          assert.deepEqual([p, l], [2, 2]);
          assert.equal(
            yield* section.refresh(["other", "run", "leaf", "leaf"], { timeout: 500 }),
            "Ready",
          );
          assert.deepEqual([p, l], [3, 3]);
          assert.equal(
            yield* section.refresh(["other", "leaf", "leaf"], { timeout: 500 }),
            "Ready",
          );
          assert.deepEqual([p, l], [3, 4]);
        });
        yield* main.pipe(Effect.provide(Router.memory({ routes: R, url: "/" })));
      }),
    ),
  );
});

await test("a woken caller can immediately await the replacement visit or the next attempt", async () => {
  const { makeVisitWait } = await import("../dist/visit.js");
  const exercise = async (nextSequence: number) => {
    let sequence = 0;
    const wait = makeVisitWait(() => sequence);
    const options = { timeout: "1 second" } as const;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* monitorRequest() {
          wait.begin(sequence, 1);
          const caller = yield* Effect.forkScoped(
            Effect.gen(function* awaitReplacement() {
              assert.equal(yield* wait.awaitVisit(0, options), "Abandoned");
              return yield* wait.awaitVisit(nextSequence, options);
            }),
            { startImmediately: true },
          );
          sequence = nextSequence;
          wait.begin(sequence, 2);
          wait.end(0, 1, "Failed");
          wait.end(sequence, 2, "Ready");
          assert.equal(yield* Fiber.join(caller), "Ready");
        }),
      ),
    );
  };
  await exercise(0);
  await exercise(1);
});

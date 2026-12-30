import assert from "node:assert/strict";
import test from "node:test";
import { Route, Router } from "@effect/ui";
import { Effect, Queue, Stream } from "effect";
import { define, redirect } from "effect-ui-route-tree";
import { shareRefreshableSection } from "effect-ui-route-tree/effect-ui";

const routes = Route.union({ Start: Route.make("/start"), Final: Route.make("/final") });
const run = async (target: "start" | "root" | "native" | undefined) => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* driveRedirect() {
        const native = yield* Router.Router;
        const started = yield* Queue.unbounded<boolean>();
        const gate = yield* Queue.unbounded<boolean>();
        const ended = yield* Queue.unbounded<boolean>();
        const router: Router.Router = {
          ...native,
          navigate: (href, options) =>
            href === "/final" && options?.replace === true
              ? Queue.offer(started, true).pipe(
                  Effect.andThen(Queue.take(gate)),
                  Effect.andThen(native.navigate(href, options)),
                  Effect.ensuring(Queue.offer(ended, true)),
                )
              : native.navigate(href, options),
        };
        let admitted = false;
        let reads = 0;
        const d = define<typeof routes.Type>();
        const root = d.root(
          "root",
          () => "root",
          () => Effect.void,
        );
        const start = d.child(
          root,
          "start",
          () => "start",
          () =>
            Effect.sync(() => {
              reads += 1;
              return reads;
            }),
          {
            beforeLoad: () =>
              Effect.suspend(() => (admitted ? Effect.void : Effect.fail(redirect("/final")))),
          },
        );
        const final = d.child(
          root,
          "final",
          () => "final",
          () => Effect.void,
        );
        const check = Effect.gen(function* checkRetirement() {
          const section = yield* shareRefreshableSection(routes, (r) =>
            r._tag === "Start" ? start : final,
          );
          yield* Effect.forkScoped(Stream.runDrain(section.changes), { startImmediately: true });
          yield* Queue.take(started);
          const { seq } = native.location();
          admitted = true;
          assert.equal(yield* section.refresh("not-selected", { timeout: 100 }), "Rejected");
          assert.equal((yield* Queue.clear(ended)).length, 0);
          if (target === "native") {
            yield* native.navigate("/final");
            const next = native.location().seq;
            assert.notEqual(next, seq);
            assert.equal(yield* section.awaitVisit(next, { timeout: 500 }), "Ready");
            yield* Queue.take(ended);
            assert.equal(native.location().seq, next);
            assert.equal(reads, 0);
          } else if (target === undefined) {
            yield* Queue.offer(gate, true);
            yield* Queue.take(ended);
            assert.equal(native.location().route._tag, "Final");
            assert.equal(reads, 0);
          } else {
            assert.equal(yield* section.refresh(target, { timeout: 500 }), "Ready");
            yield* Queue.take(ended);
            assert.equal(native.location().seq, seq);
            assert.equal(native.location().route._tag, "Start");
            assert.equal(reads, 1);
          }
        });
        yield* check.pipe(Effect.provideService(Router.Router, router));
      }),
    ).pipe(Effect.provide(Router.memory({ routes, url: "/start" })), Effect.timeout("2 seconds")),
  );
};

await test("an accepted same-entry leaf refresh retires a suspended redirect", async () => {
  await run("start");
});
await test("an accepted ancestor refresh retires the suspended child's redirect", async () => {
  await run("root");
});
await test("native navigation retires the suspended redirect without another replacement", async () => {
  await run("native");
});
await test("a rejected refresh does not cancel the original redirect", async () => {
  await run(undefined);
});

import { runScoped as run, watchMatched } from "./scoped-session.mts";
import assert from "node:assert/strict";
import test from "node:test";
import { Route, Router } from "@effect/ui";
import { Deferred, Effect, Option, Fiber, Queue, Stream } from "effect";
import { define } from "effect-ui-route-tree";
import { shareRefreshableSection } from "effect-ui-route-tree/effect-ui";
import { makeReceiptController } from "../dist/receipt.js";

const options = { timeout: "750 millis" } as const;

await test("primary: an obsolete receipt cannot occupy the next visit's slot", async () => {
  await run(
    Effect.gen(function* exercise() {
      let sequence = 1;
      const controller = makeReceiptController();
      const port = yield* controller.connect(() => sequence);
      const prior = yield* Effect.forkScoped(
        Effect.gen(function* runPrior() {
          const ended = yield* controller.refresh("old", options);
          return [ended, yield* controller.refresh("reentrant", options)];
        }),
        { startImmediately: true },
      );
      sequence = 2;
      const next = yield* Effect.forkScoped(controller.refresh("new", options), {
        startImmediately: true,
      });
      assert.deepEqual(yield* Fiber.join(prior), ["Abandoned", "Rejected"]);
      const queued = Option.getOrThrow(yield* Stream.runHead(port.requests));
      assert.equal(queued.command, "new");
      assert.equal(queued.seq, 2);
      port.begin(2, 1, queued);
      port.terminal(1, 1, "Ready");
      assert.equal(next.pollUnsafe(), undefined);
      port.terminal(2, 1, "Ready");
      assert.equal(yield* Fiber.join(next), "Ready");
    }),
  );
});

const scenario = async (target: "shared" | "root", replaced: boolean) => {
  const routes = Route.union({ Start: Route.make("/start"), Next: Route.make("/next") });
  await run(
    Effect.gen(function* delayCommit() {
      const native = yield* Router.Router;
      const held = yield* Deferred.make<undefined>();
      const release = yield* Deferred.make<undefined>();
      const processed = yield* Deferred.make<undefined>();

      let armed = false;
      let commandReads = 0;
      let replacementReads = 0;
      let rootReads = 0;
      let sharedReads = 0;
      const router = {
        ...native,
        location: () => {
          if (armed) {
            commandReads += 1;
          }
          if (armed && commandReads === 3) {
            Deferred.doneUnsafe(processed, Effect.succeed(undefined));
          }
          return native.location();
        },
        changes: native.changes.pipe(
          Stream.mapEffect((location) =>
            location.route._tag === "Next"
              ? Deferred.succeed(held, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(location),
                )
              : Effect.succeed(location),
          ),
        ),
      };
      const d = define<typeof routes.Type>();
      const root = d.root(
        "root",
        () => "",
        () =>
          Effect.sync(() => {
            rootReads += 1;
            return rootReads;
          }),
      );
      const shared = d.child(
        root,
        "shared",
        () => "",
        () =>
          Effect.sync(() => {
            sharedReads += 1;
            return sharedReads;
          }),
      );
      const replacement = d.child(
        root,
        "replacement",
        () => "",
        () =>
          Effect.sync(() => {
            replacementReads += 1;
            return replacementReads;
          }),
      );
      const outgoing = d.child(
        shared,
        "outgoing",
        () => "",
        () => Effect.void,
      );
      const incoming = d.child(
        replaced ? replacement : shared,
        "incoming",
        () => "",
        () => Effect.void,
      );
      yield* Effect.gen(function* checkCommittedVisit() {
        const section = yield* shareRefreshableSection(routes, (r) =>
          r._tag === "Start" ? outgoing : incoming,
        );
        const ready = yield* watchMatched(section);
        assert.equal((yield* Queue.take(ready)).location._tag, "Start");
        yield* native.navigate("/next");
        yield* Deferred.await(held);
        armed = true;
        const refresh = yield* Effect.forkScoped(section.refresh(target, options), {
          startImmediately: true,
        });
        yield* Deferred.await(processed);
        armed = false;
        yield* Deferred.succeed(release, undefined);
        assert.equal((yield* Queue.take(ready)).location._tag, "Next");
        const expected = replaced && target === "shared" ? "Rejected" : "Ready";
        assert.equal(yield* Fiber.join(refresh), expected);
        assert.equal(rootReads, target === "root" ? 2 : 1);
        assert.equal(sharedReads, replaced ? 1 : 2);
        assert.equal(replacementReads, replaced ? 1 : 0);
      }).pipe(Effect.provideService(Router.Router, router));
    }).pipe(Effect.provide(Router.memory({ routes, url: "/start" }))),
  );
};

await test("primary: an acknowledged refresh follows a retained parent into the committed visit", async () => {
  await scenario("shared", false);
});
await test("holdout: an ancestor refresh also joins the committed visit", async () => {
  await scenario("root", false);
});
await test("negative: an outgoing-only target does not invalidate an unrelated replacement", async () => {
  await scenario("shared", true);
});

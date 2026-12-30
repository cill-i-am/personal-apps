import assert from "node:assert/strict";
import test from "node:test";
import { Route, Router } from "@effect/ui";
import { Effect, Fiber } from "effect";
import { define, unavailable } from "effect-ui-route-tree";
import { shareRefreshableSection } from "effect-ui-route-tree/effect-ui";

import { observeBoundary } from "./receipt-case.mts";

await test("only a live refresh is witnessed, one valid retry works, and bad or unbounded commands do not read", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* issueRefresh() {
        const R = Route.union({ Home: Route.make("/") });
        const d = define();

        let fail = true;
        let reads = 0;
        const leaf = d.root(
          "leaf",
          () => "",
          () =>
            Effect.suspend(() => {
              reads += 1;
              return fail ? Effect.fail(unavailable("retry")) : Effect.void;
            }),
        );
        const run = Effect.gen(function* observeRenewal() {
          const section = yield* shareRefreshableSection(R, () => leaf);
          const { watch, failed } = yield* observeBoundary(section);
          assert.equal(failed._tag, "Failed");
          const sparse = [];
          sparse.length = 2;
          for (const bad of [
            undefined,
            null,
            {},
            4,
            "missing",
            [],
            ["not-selected"],
            ["leaf", undefined],
            sparse,
            [failed.retry],
          ]) {
            assert.equal(yield* section.refresh(bad, { timeout: 50 }), "Rejected");
          }
          assert.equal(yield* section.refresh("leaf", { timeout: "Infinity" }), "Rejected");
          assert.equal(yield* section.refresh("leaf", { timeout: 0 }), "TimedOut");
          assert.equal(reads, 1);
          const native = yield* Router.Router;
          const { seq } = native.location();
          yield* native.navigate("/#retry");
          yield* Effect.sleep(10);
          assert.equal(native.location().seq, seq);
          assert.equal(reads, 1);
          fail = false;
          assert.equal(yield* section.refresh(failed.retry, { timeout: 100 }), "Ready");
          assert.equal(reads, 2);
          assert.equal(yield* section.refresh(failed.retry, { timeout: 100 }), "Rejected");
          yield* Fiber.interrupt(watch);
          assert.equal(yield* section.refresh("leaf", { timeout: 100 }), "Rejected");
          assert.equal(reads, 2);
        });
        yield* run.pipe(Effect.provide(Router.memory({ routes: R, url: "/" })));
      }),
    ).pipe(Effect.timeout(1500)),
  );
});

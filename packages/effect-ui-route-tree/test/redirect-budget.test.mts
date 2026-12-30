import assert from "node:assert/strict";
import test from "node:test";
import { Route, Router } from "@effect/ui";
import { watchMatched } from "./scoped-session.mts";
import type { Scope } from "effect";
import { Deferred, Effect, Option, Queue, Schema, Stream } from "effect";
import { atRoute, define } from "effect-ui-route-tree";
import { observe, redirectTo, shareRefreshableSection } from "effect-ui-route-tree/effect-ui";

const stepNumber = Schema.decodeUnknownSync(
  Schema.Struct({ _tag: Schema.Literal("Step"), params: Schema.Struct({ n: Schema.Int }) }),
);
const routes = () =>
  Route.union({
    Step: Route.make("/step/:n", { params: { n: Schema.Int } }),
    Chosen: Route.make("/chosen"),
    Final: Route.make("/final"),
  });
const run = async (
  r: ReturnType<typeof routes>,
  body: Effect.Effect<void, never, Scope.Scope | Router.Router>,
  url = "/step/1",
) => {
  await Effect.runPromise(
    Effect.scoped(body).pipe(
      Effect.provide(Router.memory({ routes: r, url })),
      Effect.timeout("3 seconds"),
    ),
  );
};
const competingNavigation = async (action: "push" | "replace") => {
  const r = routes();
  const stepTo = (n: number) => r.Step({ params: { n } });
  const chosen = r.Chosen();
  const final = r.Final();
  const heldTarget = action === "push" ? chosen : stepTo(9);
  await run(
    r,
    Effect.gen(function* exercise() {
      const native = yield* Router.Router;
      const started = yield* Deferred.make<undefined>();
      const retired = yield* Deferred.make<undefined>();

      const attempted: string[] = [];
      const d = define<typeof r.Type>();
      const step = define<typeof r.cases.Step.Type>().root(
        "step",
        (page) => String(page.params.n),
        (page) =>
          Effect.suspend(() => {
            attempted.push(`step:${page.params.n}`);
            return Effect.fail(
              redirectTo(r, page.params.n === 8 ? heldTarget : stepTo(page.params.n + 1)),
            );
          }),
      );
      const selected = d.root(
        "chosen",
        () => "chosen",
        () =>
          Effect.suspend(() => {
            attempted.push("chosen");
            return Effect.fail(redirectTo(r, final));
          }),
      );
      const done = d.root(
        "final",
        () => "final",
        () => Effect.sync(() => attempted.push("final")),
      );
      const router: Router.Router = {
        ...native,
        navigate: (href, options) =>
          href === r.print(heldTarget) && options?.replace === true
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(Deferred.succeed(retired, undefined)),
              )
            : native.navigate(href, options),
      };
      yield* Effect.gen(function* compete() {
        const section = yield* shareRefreshableSection(r, (page) => {
          if (page._tag === "Step") {
            return atRoute(page, step);
          }
          return page._tag === "Chosen" ? selected : done;
        });
        const events = yield* watchMatched(section, true);
        yield* Deferred.await(started);
        assert.equal(native.location().seq, 7);
        assert.equal(stepNumber(native.location().route).params.n, 8);
        assert.equal(native.location().url, "/step/8");
        const result = yield* action === "push" ? native.push(chosen) : native.replace(chosen);
        assert.equal(result, "navigated");
        const settled = yield* Queue.take(events);
        assert.equal(settled.boundary._tag, "Ready");
        assert.equal(settled.location._tag, "Final");
        yield* Deferred.await(retired);
        assert.equal(native.location().route._tag, "Final");
        assert.equal(native.location().seq, 9);
        assert.deepEqual(attempted, [
          ...Array.from({ length: 8 }, (_, i) => `step:${i + 1}`),
          "chosen",
          "final",
        ]);
      }).pipe(Effect.provideService(Router.Router, router));
    }),
  );
};

await test("primary: a user push to the intended target starts a new redirect budget", async () => {
  await competingNavigation("push");
});
await test("holdout: an unrelated native replacement starts its own redirect budget", async () => {
  await competingNavigation("replace");
});

await Promise.all(
  [0, 7, 8].map(async (hops) => {
    await test(`Ready after ${hops} redirects starts a fresh budget for a same-entry refresh`, async () => {
      const r = routes();
      const d = define<typeof r.Type>();
      await run(
        r,
        Effect.gen(function* exercise() {
          const router = yield* Router.Router;
          let refreshing = false;
          const step = define<typeof r.cases.Step.Type>().root(
            "step",
            (page) => String(page.params.n),
            (page) =>
              Effect.suspend(() => {
                const { n } = page.params;
                if (n < 8) {
                  return Effect.fail(redirectTo(r, r.Step({ params: { n: n + 1 } })));
                }
                return refreshing ? Effect.fail(redirectTo(r, r.Final())) : Effect.void;
              }),
          );
          const final = d.root(
            "final",
            () => "final",
            () => Effect.void,
          );
          const section = yield* shareRefreshableSection(r, (page) =>
            page._tag === "Step" ? atRoute(page, step) : final,
          );
          const events = yield* watchMatched(section, true);
          const landing = yield* Queue.take(events);
          assert.deepEqual(
            [landing.boundary._tag, r.print(landing.location), router.location().seq],
            ["Ready", "/step/8", hops],
          );
          refreshing = true;
          const receipt = yield* section.refresh("step", { timeout: "1 second" });
          const next = yield* Queue.take(events);
          assert.deepEqual(
            [receipt, next.boundary._tag, r.print(next.location), router.location().seq],
            ["Abandoned", "Ready", "/final", hops + 1],
          );
        }),
        `/step/${8 - hops}`,
      );
    });
  }),
);

await Promise.all(
  [false, true].map(async (held) => {
    await test(`negative: consecutive redirects stop at eight hops${held ? " even if the host suspends after committing" : ""}`, async () => {
      const r = routes();
      const attempted: number[] = [];
      const step = define<typeof r.cases.Step.Type>().root(
        "step",
        (page) => String(page.params.n),
        (page) =>
          Effect.suspend(() => {
            attempted.push(page.params.n);
            return Effect.fail(redirectTo(r, r.Step({ params: { n: page.params.n + 1 } })));
          }),
      );
      await run(
        r,
        Effect.gen(function* exercise() {
          const router = yield* Router.Router;
          let retirements = 0;
          const host: Router.Router = held
            ? {
                ...router,
                navigate: (href, options) =>
                  href === "/step/9"
                    ? router.navigate(href, options).pipe(
                        Effect.andThen(Effect.never),
                        Effect.ensuring(
                          Effect.sync(() => {
                            retirements += 1;
                          }),
                        ),
                      )
                    : router.navigate(href, options),
              }
            : router;
          const result = Option.getOrThrow(
            yield* observe(r, (page) => {
              assert.equal(page._tag, "Step");
              return atRoute(page, step);
            }).pipe(
              Stream.filter((s) => s.boundary._tag === "Failed"),
              Stream.runHead,
              Effect.provideService(Router.Router, host),
            ),
          );
          assert.equal(result.boundary._tag, "Failed");
          assert.equal(retirements, held ? 1 : 0);
          assert.equal(result.boundary.issue._tag, "Unavailable");
          assert.match(result.boundary.issue.message, /looping route redirect/u);
          assert.equal(router.location().seq, 8);
          assert.equal(stepNumber(router.location().route).params.n, 9);
          assert.equal(router.location().url, "/step/9");
          assert.deepEqual(attempted, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
        }),
      );
    });
  }),
);

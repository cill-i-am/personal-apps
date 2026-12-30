import { countParse, outsideLocation } from "./scoped-session.mts";
import assert from "node:assert/strict";
import test from "node:test";
import { Route, Router } from "@effect/ui";
import { Deferred, Effect, Option, Queue, Stream } from "effect";
import { define } from "effect-ui-route-tree";
import {
  observeSection,
  shareRefreshableSection,
  shareSection,
} from "effect-ui-route-tree/effect-ui";

import type { Scope } from "effect";
import type { SectionOutcome } from "effect-ui-route-tree/effect-ui";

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

await test("primary: identical outside href echoes do not reparse or republish the section", async () => {
  const routes = Route.union({ Home: Route.make("/"), Report: Route.make("/report") });
  const codec = Route.union({ Report: routes.routes.Report });
  const parsed = countParse(codec);
  const href = "/?src=a%2Bb&src=a+b";
  await run(
    routes,
    href,
    Effect.gen(function* exercise() {
      const router = yield* Router.Router;
      const events = yield* Queue.unbounded<SectionOutcome<typeof codec.Type>>();
      const segment = define<typeof codec.Type>().root(
        "report",
        () => "",
        () => Effect.die("outside read"),
      );
      const session = yield* shareSection(codec, () => segment);
      yield* session.changes.pipe(
        Stream.runForEach((v) => Queue.offer(events, v)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const first = yield* Queue.take(events);
      assert.equal(first._tag, "Outside");
      yield* router.navigate(href);
      yield* router.navigate(`${href}#note`);
      const next = yield* Queue.take(events);
      assert.equal(next._tag, "Outside");
      assert.equal(next.location.hash, "#note");
      assert.equal(next.location.seq, first.location.seq);
      yield* router.navigate(`${href}#note`);
      yield* router.navigate(`${href}#next`);
      const last = yield* Queue.take(events);
      assert.equal(last._tag, "Outside");
      assert.equal(last.location.hash, "#next");
      assert.deepEqual(parsed, [href]);
    }),
  );
});

await test("holdout: silent fragment Back and a later native visit expose the correct location and lifecycle", async () => {
  const routes = Route.union({ Home: Route.make("/"), Report: Route.make("/report") });
  const codec = routes.subset(["Report"]);
  await run(
    routes,
    "/?src=a",
    Effect.gen(function* exercise() {
      const router = yield* Router.Router;
      const events = yield* Queue.unbounded<SectionOutcome<typeof codec.Type>>();
      const released = yield* Deferred.make<undefined>();
      let reads = 0;
      let releases = 0;
      const report = define<typeof codec.Type>().root(
        "report",
        () => "",
        () =>
          Effect.acquireRelease(
            Effect.sync(() => {
              reads += 1;
              return reads;
            }),
            () =>
              Effect.sync(() => {
                releases += 1;
                return releases;
              }).pipe(Effect.andThen(Deferred.succeed(released, undefined))),
          ),
      );
      const session = yield* shareRefreshableSection(codec, () => report);
      yield* session.changes.pipe(
        Stream.filter((e) => e._tag === "Outside" || e.snapshot.boundary._tag === "Ready"),
        Stream.runForEach((e) => Queue.offer(events, e)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const initial = yield* Queue.take(events);
      assert.equal(initial._tag, "Outside");
      yield* router.navigate("/?src=a#note");
      assert.equal(outsideLocation(yield* Queue.take(events)).hash, "#note");
      yield* router.back;
      assert.equal(router.location().seq, initial.location.seq);
      assert.equal(router.location().hash, "");
      assert.equal(outsideLocation(Option.getOrThrow(yield* session.current)), router.location());
      assert.equal(
        outsideLocation(Option.getOrThrow(yield* Stream.runHead(session.changes))),
        router.location(),
      );
      assert.equal(yield* session.awaitVisit(initial.location.seq, { timeout: 500 }), "Outside");
      assert.deepEqual([reads, releases], [0, 0]);
      yield* router.navigate("/report");
      const entered = yield* Queue.take(events);
      assert.equal(entered._tag, "Matched");
      assert.equal(yield* session.awaitVisit(router.location().seq, { timeout: 500 }), "Ready");
      assert.deepEqual([reads, releases], [1, 0]);
      yield* router.back;
      const outside = yield* Queue.take(events);
      assert.equal(outside._tag, "Outside");
      assert.equal(outside.location, router.location());
      assert.equal(yield* session.awaitVisit(router.location().seq, { timeout: 500 }), "Outside");
      yield* Deferred.await(released);
      assert.deepEqual([reads, releases], [1, 1]);
    }),
  );
});

await test("negative: different native locations with the same sequence are not duplicates", async () => {
  const routes = Route.union({ Home: Route.make("/"), Report: Route.make("/report") });
  const codec = routes.subset(["Report"]);
  await run(
    routes,
    "/",
    Effect.gen(function* exercise() {
      const router = yield* Router.Router;
      const events = yield* Queue.unbounded<SectionOutcome<typeof codec.Type>>();
      const report = define<typeof codec.Type>().root(
        "report",
        () => "",
        () => Effect.die("outside read"),
      );
      yield* observeSection(codec, () => report).pipe(
        Stream.runForEach((e) => Queue.offer(events, e)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const initial = yield* Queue.take(events);
      assert.equal(initial._tag, "Outside");
      yield* router.navigate("/#first");
      const first = yield* Queue.take(events);
      yield* router.navigate("/#second");
      const second = yield* Queue.take(events);
      assert.equal(first._tag, "Outside");
      assert.equal(second._tag, "Outside");
      assert.notEqual(first.location, second.location);
      assert.deepEqual(
        [initial.location.seq, first.location.seq, second.location.seq],
        [initial.location.seq, initial.location.seq, initial.location.seq],
      );
      assert.deepEqual([first.location.hash, second.location.hash], ["#first", "#second"]);
    }),
  );
});

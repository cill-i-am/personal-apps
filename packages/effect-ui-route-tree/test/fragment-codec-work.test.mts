import { countParse, outsideLocation } from "./scoped-session.mts";
import assert from "node:assert/strict";
import test from "node:test";
import { Route, Router } from "@effect/ui";
import { Effect, Queue, Schema, Stream } from "effect";
import { data, define } from "effect-ui-route-tree";
import { shareRefreshableSection, shareSection } from "effect-ui-route-tree/effect-ui";

import type { Scope } from "effect";
import type { SectionOutcome, SectionSession } from "effect-ui-route-tree/effect-ui";

const run = async (
  routes: Router.Routes,
  url: string,
  body: Effect.Effect<void, never, Scope.Scope | Router.Router>,
) => {
  await Effect.runPromise(
    Effect.scoped(body).pipe(
      Effect.provide(Router.memory({ routes, url })),
      Effect.timeout("5 seconds"),
    ),
  );
};
const watching = <L,>(session: SectionSession<L>) =>
  Effect.gen(function* subscribe() {
    const events = yield* Queue.unbounded<SectionOutcome<L>>();
    yield* session.changes.pipe(
      Stream.filter((e) => e._tag === "Outside" || e.snapshot.boundary._tag === "Ready"),
      Stream.runForEach((e) => Queue.offer(events, e)),
      Effect.forkScoped({ startImmediately: true }),
    );
    return events;
  });

await test("wide dashboard: each unrelated section decodes once while all distinct anchor changes remain observable", async () => {
  const anchors = 12;
  const width = 24;
  const panels = Object.fromEntries(
    Array.from(
      { length: width },
      (_, i) => [`Panel${i}`, Route.make(`/admin/panel-${i}`)] as const,
    ),
  );
  const routes = Route.union({ Dashboard: Route.make("/admin/dashboard"), ...panels });
  const href = "/admin/dashboard?source=a%2Bb";
  await run(
    routes,
    href,
    Effect.gen(function* exercise() {
      const router = yield* Router.Router;
      const all = yield* Effect.forEach(Object.entries(panels), ([tag, route]) =>
        Effect.gen(function* watchPanel() {
          const codec = Route.union({ [tag]: route });
          const calls = countParse(codec);
          let selects = 0;
          const node = define<typeof codec.Type>().root(
            tag,
            () => "",
            () => Effect.die("unrelated read"),
          );
          const session = yield* shareSection(codec, () => {
            selects += 1;
            return node;
          });
          const events = yield* watching(session);
          const first = yield* Queue.take(events);
          assert.equal(first._tag, "Outside");
          return { events, calls, selects: () => selects };
        }),
      );
      for (let i = 0; i < anchors; i += 1) {
        const hash = `#section-${i}`;
        yield* router.navigate(href + hash);
        for (const { events } of all) {
          const next = yield* Queue.take(events);
          assert.equal(next._tag, "Outside");
          assert.equal(next.location.hash, hash);
          assert.equal(next.location.seq, 0);
        }
        yield* router.navigate(href + hash);
      }
      assert.ok(all.every((x) => x.selects() === 0));
      const count = all.reduce((sum, x) => sum + x.calls.length, 0);
      assert.equal(
        count,
        width,
        `section parse calls: ${count}; expected ${width} for ${anchors} distinct fragments`,
      );
      assert.ok(all.every((x) => x.calls[0] === href));
    }),
  );
});

await test("warm dynamic office: outside anchor updates are cheap, but entry, departure and refresh retain admission semantics", async () => {
  const routes = Route.union({
    Overview: Route.make("/office"),
    Record: Route.make("/office/record/:id", { params: { id: Schema.Int } }),
  });
  const codec = Route.union({ Record: routes.routes.Record });
  const calls = countParse(codec);
  await run(
    routes,
    "/office/record/41",
    Effect.gen(function* exercise() {
      const router = yield* Router.Router;
      const selects: number[] = [];
      const guards: number[] = [];
      const reads: number[] = [];
      const releases: number[] = [];
      const tree = define<typeof codec.Type>();
      const owner = tree.root(
        "office",
        () => "office",
        () => Effect.succeed("office"),
      );
      const leaf = tree.child(
        owner,
        "record",
        (r) => String(r.params.id),
        (r, parent) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              reads.push(r.params.id);
              return `${parent}/${r.params.id}`;
            }),
            () => Effect.sync(() => releases.push(r.params.id)),
          ),
        { beforeLoad: (r) => Effect.sync(() => guards.push(r.params.id)) },
      );
      const session = yield* shareRefreshableSection(codec, (r) => {
        selects.push(r.params.id);
        return leaf;
      });
      const events = yield* watching(session);
      const first = yield* Queue.take(events);
      assert.equal(first._tag, "Matched");
      assert.equal(data(first.snapshot, leaf), "office/41");
      yield* router.navigate("/office");
      assert.equal((yield* Queue.take(events))._tag, "Outside");
      for (const hash of ["#details", "#history", "#meta"]) {
        yield* router.navigate(`/office${hash}`);
        assert.equal(outsideLocation(yield* Queue.take(events)).hash, hash);
      }
      yield* router.navigate("/office/record/42");
      const entered = yield* Queue.take(events);
      assert.equal(entered._tag, "Matched");
      assert.equal(data(entered.snapshot, leaf), "office/42");
      assert.equal(yield* session.refresh("record", { timeout: 500 }), "Ready");
      const refreshed = yield* Queue.take(events);
      assert.equal(refreshed._tag, "Matched");
      assert.equal(data(refreshed.snapshot, leaf), "office/42");
      assert.deepEqual(selects, [41, 42, 42]);
      assert.deepEqual(guards, [41, 42, 42]);
      assert.deepEqual(reads, [41, 42, 42]);
      assert.deepEqual(releases, [41, 42]);
      assert.deepEqual(calls, [
        "/office/record/41",
        "/office",
        "/office/record/42",
        "/office/record/42",
      ]);
    }),
  );
});

await test("negative: each real navigation must decode again, including a return to the same previous outside URL", async () => {
  const routes = Route.union({
    Away: Route.make("/away/:id", { params: { id: Schema.Int } }),
    Report: Route.make("/report"),
  });
  const codec = Route.union({ Report: routes.routes.Report });
  const calls = countParse(codec);
  await run(
    routes,
    "/away/1",
    Effect.gen(function* exercise() {
      const router = yield* Router.Router;
      const report = define<typeof codec.Type>().root(
        "report",
        () => "",
        () => Effect.die("outside read"),
      );
      const session = yield* shareSection(codec, () => report);
      const events = yield* watching(session);
      assert.equal(outsideLocation(yield* Queue.take(events)).url, "/away/1");
      yield* router.navigate("/away/2");
      assert.equal(outsideLocation(yield* Queue.take(events)).url, "/away/2");
      yield* router.back;
      assert.equal(outsideLocation(yield* Queue.take(events)).url, "/away/1");
      assert.deepEqual(calls, ["/away/1", "/away/2", "/away/1"]);
    }),
  );
});

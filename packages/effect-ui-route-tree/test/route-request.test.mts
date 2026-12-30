import assert from "node:assert/strict";
import test from "node:test";
import { Effect, Queue, Stream } from "effect";
import { data, define, resolveRequests } from "effect-ui-route-tree";

import type { RouteRequest, Snapshot } from "effect-ui-route-tree";

const page = { id: "report" };
const inherit = (prototype: object) => {
  const child: unknown = Object.create(prototype);
  assert.ok(
    typeof child === "object" && child !== null && Object.getPrototypeOf(child) === prototype,
  );
  return child;
};
const locationPrototype = {
  get location() {
    return page;
  },
};
const inherited = inherit(locationPrototype);
assert.ok("location" in inherited && inherited.location === page);
const structuralCases = [
  ["plain", { location: page }],
  ["own outside metadata", { location: page, outside: false }],
  ["inherited outside metadata", Object.assign(inherit({ outside: true }), { location: page })],
  ["inherited location", inherited],
  [
    "non-enumerable location",
    Object.defineProperty({ location: page }, "location", { value: page, enumerable: false }),
  ],
  [
    "unrelated getter",
    {
      location: page,
      get metadata() {
        throw new Error("unexpected metadata read");
      },
    },
  ],
] as const;
await Promise.all(
  structuralCases.map(async ([kind, request]) => {
    await test(`resolveRequests admits a structural request with ${kind}`, async () => {
      const calls: [string, unknown][] = [];
      const leaf = define<unknown>().root(
        "report",
        () => "",
        (location) => Effect.succeed(location),
        {
          beforeLoad: (location) => Effect.sync(() => calls.push(["admit", location])),
        },
      );
      const snapshots = await Effect.runPromise(
        resolveRequests(Stream.succeed(request), (location) => {
          calls.push(["select", location]);
          return leaf;
        }).pipe(Stream.runCollect),
      );
      assert.deepEqual(calls, [
        ["select", page],
        ["admit", page],
      ]);
      assert.deepEqual(
        snapshots.map((s) => s.boundary._tag),
        ["Pending", "Ready"],
      );
      assert.ok(snapshots[1]);
      assert.equal(data(snapshots[1], leaf), page);
    });
  }),
);

await test("same-key visits retain the parent and reload only the invalidated subtree", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* exercise() {
        const input = yield* Queue.unbounded<RouteRequest<typeof page>>();
        const ready = yield* Queue.unbounded<Snapshot<typeof page>>();
        let children = 0;
        let invalidationReads = 0;
        let locationReads = 0;
        let parents = 0;
        const tree = define<typeof page>();
        const parent = tree.root(
          "team",
          () => "",
          () =>
            Effect.sync(() => {
              parents += 1;
              return parents;
            }),
        );
        const child = tree.child(
          parent,
          "report",
          () => "",
          () =>
            Effect.sync(() => {
              children += 1;
              return children;
            }),
        );
        yield* resolveRequests(Stream.fromQueue(input), () => child, { trace: true }).pipe(
          Stream.filter((s) => s.boundary._tag === "Ready"),
          Stream.runForEach((s) => Queue.offer(ready, s)),
          Effect.forkScoped({ startImmediately: true }),
        );
        class Refresh {
          readonly target = page;
          get location() {
            locationReads += 1;
            return this.target;
          }
          get invalidateFrom() {
            invalidationReads += 1;
            return this.target.id;
          }
        }
        const visit = { location: page };
        for (const [request, expected] of [
          [visit, [1, 1]],
          [new Refresh(), [1, 2]],
          [visit, [1, 2]],
          [Object.defineProperty({ location: page }, "invalidateFrom", { value: "team" }), [2, 3]],
        ] as const) {
          yield* Queue.offer(input, request);
          const snapshot = yield* Queue.take(ready);
          assert.deepEqual([data(snapshot, parent), data(snapshot, child)], expected);
        }
        assert.equal(locationReads, 1);
        assert.equal(invalidationReads, 1);
      }),
    ).pipe(Effect.timeout("3 seconds")),
  );
});

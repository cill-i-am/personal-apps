import { bounded } from "./report-server.mts";
import assert from "node:assert/strict";
import test from "node:test";
import { Effect, Exit, Option } from "effect";
import { makePublicRead } from "effect-ui-route-tree/intent";
import { primary, holdout } from "./read-cached-case.mts";

await test("cached public inspection skips missing, pending and expired values without starting work", async () => {
  const result = await bounded(primary(), "non-starting inspection");
  assert.deepEqual(result, {
    missing: { cached: null },
    pending: { cached: null },
    settled: { cached: "public:41:1" },
    expired: { cached: null },
    beforeSelected: [41],
    selected: "public:41:2",
    negative: { cached: "public:99:3" },
    reads: [41, 41, 99],
  });
});

await test("holdout: cached inspection preserves decoded keys, capacity eviction and the closed-owner boundary", async () => {
  assert.deepEqual(await holdout(), {
    canonical: { cached: "Été:ga" },
    distinct: { cached: null },
    evicted: { cached: null },
    retained: { cached: "Été:en" },
    late: "Failure",
    reads: ["Été:ga", "Été:en"],
  });
});

await test("typed failure is not retained and a successful void is not mistaken for a missing value", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* exercise() {
        const calls: string[] = [];
        const cache = yield* makePublicRead(
          (key: string) =>
            Effect.suspend(() => {
              calls.push(key);
              return key === "bad" ? Effect.fail("unavailable") : Effect.void;
            }),
          { freshFor: "1 minute" },
        );
        assert.deepEqual(yield* Effect.exit(cache.read("bad")), Exit.fail("unavailable"));
        assert.ok(Option.isNone(yield* cache.readCached("bad")));
        assert.deepEqual(calls, ["bad"]);
        yield* cache.warm("void");
        assert.deepEqual(yield* cache.readCached("void"), Option.some(undefined));
        assert.deepEqual(calls, ["bad", "void"]);
      }),
    ),
  );
});

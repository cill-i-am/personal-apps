import { watchMatched } from "./scoped-session.mts";
import assert from "node:assert/strict";
import test from "node:test";
import { Route, Router } from "@effect/ui";
import { Effect, Queue, Schema } from "effect";
import { data, define, forbidden } from "effect-ui-route-tree";
import { shareRefreshableSection } from "effect-ui-route-tree/effect-ui";
import { makePublicRead } from "effect-ui-route-tree/intent";
import { archive, exercise, project } from "./search-request-case.mts";

type Fixture = typeof project | typeof archive;
const expectedRequest = (fixture: Fixture, owners: string[], url: string) => ({
  initial: `${fixture.initialKey}#1`,
  sameKey: {
    starts: [fixture.initialKey, fixture.heldKey],
    cancels: [],
    result: `${fixture.heldKey}#1`,
    panel: "full",
  },
  starts: [fixture.initialKey, fixture.heldKey, fixture.departKey, fixture.heldKey],
  cancels: [fixture.departKey],
  owners,
  restored: `${fixture.heldKey}#2`,
  url,
});

await test("primary: a typed presentation patch leaves the pending decoded data request alive", async () => {
  const result = await exercise(project, "request");
  assert.deepEqual(
    result,
    expectedRequest(project, ["41"], "/projects/41/report?edition=2&panel=full"),
  );
});

await test("holdout: an independent composite owner and case-normalized language retain the pending request", async () => {
  const result = await exercise(archive, "request");
  assert.deepEqual(
    result,
    expectedRequest(
      archive,
      ["Été:7", "Other:7", "Été:7"],
      "/archive/%C3%89t%C3%A9/7/events?lang=GA&panel=full",
    ),
  );
});

await test("negative: awaiting the physical read in the uncommitted frame or keying by presentation duplicates it", async () => {
  await Promise.all(
    (["direct", "view-in-key"] as const).map(async (mode) => {
      const result = await exercise(project, mode);
      assert.deepEqual(result.sameKey, {
        starts: ["41:1", "41:2", "41:2"],
        cancels: ["41:2"],
        result: "41:2#2",
        panel: "full",
      });
      assert.deepEqual(result.starts, ["41:1", "41:2", "41:2", "41:3", "41:2"]);
      assert.deepEqual(result.cancels, ["41:2", "41:3"]);
      assert.equal(result.restored, "41:2#3");
    }),
  );
});

const admissions = (fixture: Fixture) => [
  fixture.initialKey,
  fixture.heldKey,
  fixture.heldKey,
  fixture.departKey,
  fixture.heldKey,
];
await test("primary freshness: Back to a settled public key reuses its result within the retained owner", async () => {
  const result = await exercise(project, "public-fresh");
  assert.deepEqual(result, {
    ...expectedRequest(project, ["41"], "/projects/41/report?edition=2&panel=full"),
    starts: ["41:1", "41:2", "41:3"],
    restored: "41:2#1",
    admissions: admissions(project),
  });
});

await test("holdout freshness: crossing a composite owner retires its cache even for a fresh public result", async () => {
  const result = await exercise(archive, "public-fresh");
  assert.deepEqual(result, {
    ...expectedRequest(
      archive,
      ["Été:7", "Other:7", "Été:7"],
      "/archive/%C3%89t%C3%A9/7/events?lang=GA&panel=full",
    ),
    admissions: admissions(archive),
  });
});

await test("negative freshness: default caching shares pending reads but retains no settled result across a data boundary", async () => {
  const result = await exercise(project, "public-default");
  assert.deepEqual(result, {
    ...expectedRequest(project, ["41"], "/projects/41/report?edition=2&panel=full"),
    admissions: admissions(project),
  });
});

await test("negative admission: a fresh public result never bypasses a current route denial", async () => {
  const routes = Route.union({ Detail: Route.make("/report/:id", { params: { id: Schema.Int } }) });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* admission() {
        const router = yield* Router.Router;

        const reads: number[] = [];
        const checks: number[] = [];
        const d = define<typeof routes.Type>();
        let allowed = true;
        const owner = d.root(
          "owner",
          () => "public",
          () =>
            makePublicRead(
              (id: number) =>
                Effect.sync(() => {
                  reads.push(id);
                  return `public:${id}`;
                }),
              { freshFor: "1 minute" },
            ),
        );
        const detail = d.fromDeps(owner, "detail", {
          deps: (r) => r.params.id,
          load: (id, publicRead) => publicRead.read(id),
          beforeLoad: (r) =>
            Effect.suspend(() => {
              checks.push(r.params.id);
              return r.params.id === 1 && !allowed
                ? Effect.fail(forbidden("Read denied"))
                : Effect.void;
            }),
        });
        const section = yield* shareRefreshableSection(routes, () => detail);
        const events = yield* watchMatched(section, true);
        assert.equal(data(yield* Queue.take(events), detail), "public:1");
        yield* router.navigate("/report/2");
        assert.equal(data(yield* Queue.take(events), detail), "public:2");
        allowed = false;
        yield* router.back;
        const failed = yield* Queue.take(events);
        assert.equal(failed.boundary._tag, "Failed");
        assert.equal(failed.boundary.issue._tag, "Forbidden");
        assert.equal(data(failed, detail), undefined);
        assert.deepEqual(reads, [1, 2]);
        assert.deepEqual(checks, [1, 2, 1]);
        allowed = true;
        assert.equal(yield* section.refresh(failed.boundary.retry, { timeout: 500 }), "Ready");
        assert.equal(data(yield* Queue.take(events), detail), "public:1");
        assert.deepEqual(reads, [1, 2]);
        assert.deepEqual(checks, [1, 2, 1, 1]);
      }),
    ).pipe(
      Effect.provide(Router.memory({ routes, url: "/report/1" })),
      Effect.timeout("2 seconds"),
    ),
  );
});

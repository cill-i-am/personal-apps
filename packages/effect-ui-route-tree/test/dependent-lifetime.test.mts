import type { Scope } from "effect";
import type { Snapshot } from "effect-ui-route-tree";
import assert from "node:assert/strict";
import test from "node:test";
import { Effect, Queue, Stream } from "effect";
import { define, resolve, unavailable } from "../dist/index.js";

interface Visit {
  owner: string;
  id: string;
}
interface Handle {
  name: string;
}
const registered = (scope: Scope.Scope) => {
  const { state } = scope;
  if (state._tag !== "Open") {
    return 0;
  }
  if (state.finalizer !== undefined) {
    return 1;
  }
  assert.ok(state.finalizers);
  return state.finalizers.size;
};

await test("a retained middle frame drains its dependent workers after every abandoned grandchild", async () => {
  const live = new Set<Handle>();
  const borrowedAfterClose: string[] = [];
  const counts = { open: 0, close: 0 };
  const held: PromiseWithResolvers<undefined>[] = [];
  const terminals: string[] = [];
  const scopes: Scope.Scope[] = [];
  const acquire = (name: string, parent?: Handle) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const handle = { name };
        live.add(handle);
        counts.open += 1;
        return handle;
      }),
      (handle) =>
        Effect.sync(() => {
          if (parent && !live.has(parent)) {
            borrowedAfterClose.push(handle.name);
          }
          assert.ok(live.delete(handle));
          counts.close += 1;
        }),
    );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* exercise() {
        const requests = yield* Queue.unbounded<Visit>();
        const snapshots = yield* Queue.unbounded<Snapshot<Visit>>();
        const started = yield* Queue.unbounded<string>();
        const tree = define<Visit>();
        const root = tree.root(
          "workspace",
          (r) => r.owner,
          (r) =>
            Effect.gen(function* acquireRoot() {
              const handle = yield* acquire(r.owner);
              if (r.owner === "B") {
                return yield* Effect.fail(unavailable("Unavailable"));
              }
              return handle;
            }),
        );
        const mid = tree.fromDeps(root, "edition", {
          deps: () => 1,
          load: (_, parent) =>
            Effect.gen(function* load() {
              const handle = yield* acquire("edition", parent);
              scopes.push(yield* Effect.scope);
              return handle;
            }),
        });
        const leaf = tree.fromDeps(mid, "document", {
          deps: (r) => r.id,
          load: (id, parent) =>
            Effect.gen(function* load() {
              yield* acquire(id, parent);
              if (id.startsWith("held")) {
                const gate = Promise.withResolvers<undefined>();
                held.push(gate);
                yield* Queue.offer(started, id);
                yield* Effect.promise(async () => {
                  await gate.promise;
                });
              }
              return id;
            }),
        });
        yield* resolve(Stream.fromQueue(requests), () => leaf).pipe(
          Stream.filter((s) => s.boundary._tag !== "Pending"),
          Stream.runForEach((s) =>
            Effect.sync(() => terminals.push(s.location.id)).pipe(
              Effect.andThen(Queue.offer(snapshots, s)),
            ),
          ),
          Effect.forkScoped,
        );
        const visit = (owner: string, id: string) => Queue.offer(requests, { owner, id });
        const settled = (owner: string, id: string, tag: "Ready" | "Failed") =>
          Effect.gen(function* verifyVisit() {
            yield* visit(owner, id);
            const s = yield* Queue.take(snapshots);
            assert.deepEqual([s.location, s.boundary._tag], [{ owner, id }, tag]);
          });
        yield* settled("A", "initial", "Ready");
        const [middleScope] = scopes;
        assert.ok(middleScope);
        assert.equal(registered(middleScope), 1);
        for (let i = 0; i < 12; i += 1) {
          yield* visit("A", `held${i}`);
          assert.equal(yield* Queue.take(started), `held${i}`);
          assert.ok(registered(middleScope) <= 2);
          yield* settled("A", `kept${i}`, "Ready");
          assert.equal(registered(middleScope), 1);
          assert.equal(live.size, 3);
        }
        yield* settled("B", "unavailable", "Failed");
        assert.equal(live.size, 0);
        assert.equal(middleScope.state._tag, "Closed");
        yield* settled("A", "back", "Ready");
        for (const gate of held) {
          gate.resolve(undefined);
        }
        yield* Effect.promise(
          async () =>
            await Promise.all(
              held.map(async (g) => {
                await g.promise;
              }),
            ),
        );
        yield* settled("A", "after-delivery", "Ready");
      }),
    ).pipe(Effect.timeout("4 seconds")),
  );
  assert.deepEqual(borrowedAfterClose, []);
  assert.equal(held.length, 12);
  assert.equal(scopes.length, 2);
  assert.ok(scopes.every((s) => s.state._tag === "Closed"));
  assert.deepEqual(counts, { open: 32, close: 32 });
  assert.equal(live.size, 0);
  assert.equal(terminals.length, 16);
  assert.ok(terminals.every((id) => !id.startsWith("held")));
});

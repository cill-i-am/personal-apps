import { failingCronSink } from "./outcome.fixture.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { database } from "./fixture-db.ts";
import { Store } from "./store.ts";
import { sandbox, scheduledDemo } from "./sandbox.ts";

await test("a failed final commit and its retry share the pinned window, without disclosing mail", async (t) => {
  const env = database(t);
  const store = new Store(env, sandbox);
  const now = Date.UTC(2026, 5, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  const { seen, sink } = failingCronSink();
  env.db.exec(
    "CREATE TRIGGER block_commit BEFORE UPDATE ON ledger WHEN NEW.version=2 BEGIN SELECT RAISE(ABORT,'blocked'); END",
  );
  await assert.rejects(scheduledDemo(env, sink));
  const { book: first } = await store.load();
  assert.equal(first.rows.length, 0);
  assert.equal(first.outbox.length, 0);
  assert.equal(first.state.through, undefined);
  assert.equal(first.state.end, now / 1000);
  env.db.exec("DROP TRIGGER block_commit");
  t.mock.timers.tick(60_000);
  await scheduledDemo(env, sink);
  const { book: second } = await store.load();
  assert.equal(second.state.through, now / 1000);
  assert.ok(second.outbox.length > 0);
  t.mock.timers.tick(60_000);
  await scheduledDemo(env, sink);
  const { book: last } = await store.load();
  assert.deepEqual(last.rows, second.rows);
  assert.deepEqual(last.outbox, second.outbox);
  assert.equal(seen.length, 3);
  const [failed, replay, fresh] = seen;
  assert.match(failed.windowId, /^[a-f0-9]{64}$/u);
  assert.equal(failed.windowId, replay.windowId);
  assert.notEqual(fresh.windowId, replay.windowId);
  assert.notEqual(failed.operation, replay.operation);
  assert.deepEqual(
    seen.map((e) => [e.resumed, e.outcome, e.decision]),
    [
      [false, "failed", undefined],
      [true, "completed", "applied_with_review"],
      [false, "completed", "noop"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(seen), /example|DEMO|offline|blocked|IKEA/iu);
});

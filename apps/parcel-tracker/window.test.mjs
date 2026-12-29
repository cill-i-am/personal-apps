import assert from "node:assert/strict";
import test from "node:test";
import { gen, property } from "@anomaly/tear/pbt";
import { ledger } from "./ledger.fixture.mjs";
import { message, order, single } from "./mail.fixture.ts";
import { inSequence } from "./test-sequence.ts";

await test("a failed scan pins its interval and never republishes prior milestones", async (t) => {
  await property(
    gen.array(gen.constantFrom("cancel", "late", "confirm", "copy", "interrupt"), {
      minLength: 1,
      maxLength: 8,
    }),
    async (steps) => {
      const { sync, read } = ledger(t);
      const start = 1_800_000_000;
      const dispatch = single(
        message("dispatch", 0, "Dispatch confirmation", order, (start - 20) * 1000),
      );
      await sync(dispatch, start);
      let delivered = false;
      let time = start;
      await inSequence(steps, async (action) => {
        time += 10;
        const before = await read();
        if (action === "interrupt") {
          await assert.rejects(
            sync(async () => await Promise.reject(new Error("interrupted")), time),
            /interrupted/u,
          );
          const frozen = await read();
          assert.deepEqual(frozen, { ...before, state: { ...before.state, end: time } });
          const retry = await sync(dispatch, time + 1);
          assert.equal(retry.through, time);
        } else if (action === "late") {
          await sync(
            single(message("late", 0, "Order confirmed", order, (start - 30) * 1000)),
            time,
          );
        } else {
          const cancelled = action === "cancel";
          delivered ||= !cancelled;
          await sync(
            single(
              message(
                action,
                0,
                cancelled ? "Delivery confirmation cancelled" : "Delivery confirmation",
                order,
                (start - (action === "copy" ? 9 : 10)) * 1000,
              ),
            ),
            time,
          );
        }
        const after = await read();
        assert.equal(after.state.end, undefined);
        assert.equal(after.state.through, time);
        assert.deepEqual(
          after.outbox.map((n) => n.status),
          delivered ? ["shipped", "delivered"] : ["shipped"],
        );
        assert.deepEqual(after.outbox.slice(0, before.outbox.length), before.outbox);
        for (const notice of after.outbox) {
          assert.ok(
            after.rows.some(
              (p) =>
                p.id === notice.parcel &&
                p.events.some((e) => e.id === notice.id && e.status === notice.status),
            ),
          );
        }
      });
    },
  ).check({ name: "parcel-window", seed: 271_830, maxRuns: 40, failureDir: "none" });
});

import { strict as assert } from "node:assert";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { transition } from "../../src/delivery.ts";
import type { Delivery } from "../../src/delivery.ts";

propTest(
  "callback retries stop on acceptance, expiry or the last hosted attempt",
  { seed: 417, maxRuns: 100, failureDir: "none" },
  property(
    gen.int({ min: 0, max: 12 }),
    gen.int({ min: 0, max: 3 }),
    gen.int({ min: 1, max: 100_000 }),
    (failures, mode, now, cx) => {
      const sink = mode >= 2;
      const expire = mode % 2 === 1;
      let state: Delivery = { _tag: "Pending", attempt: 0, nextAt: now };
      const delays = sink ? [200, 400, 800] : [2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000];
      for (let i = 0; i < failures; i += 1) {
        if (state._tag !== "Pending") {
          break;
        }
        const at: number = state.nextAt;
        state = transition(state, { _tag: "Retry", now: at, sink });
        if (!sink && i === 7) {
          assert.deepEqual(state, { _tag: "Failed", attempt: 8 });
        } else {
          assert.deepEqual(state, {
            _tag: "Pending",
            attempt: i + 1,
            nextAt: at + (delays[i] ?? 800),
          });
        }
      }
      state = transition(state, expire ? { _tag: "Expire" } : { _tag: "Accepted" });
      cx.collect(state._tag);
      if (!sink && failures >= 8) {
        assert.deepEqual(state, { _tag: "Failed", attempt: 8 });
      } else {
        assert.deepEqual(
          state,
          expire
            ? { _tag: "Expired", attempt: failures }
            : { _tag: "Delivered", attempt: failures + 1 },
        );
      }
      assert.deepEqual(transition(state, { _tag: "Retry", now, sink }), state);
      assert.deepEqual(transition(state, { _tag: "Accepted" }), state);
      assert.deepEqual(transition(state, { _tag: "Expire" }), state);
    },
  ),
);

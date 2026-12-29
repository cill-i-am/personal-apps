import { strict as assert } from "node:assert";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { acknowledge, nextWakeup, verifiedUntil } from "../../src/recipient.ts";

propTest(
  "acknowledgement keeps the first timestamp across retries and clock reversals",
  { seed: 417, maxRuns: 80, failureDir: "none" },
  property(gen.int({ min: 0, max: 1000 }), gen.int({ min: 1, max: 1000 }), (first, delta) => {
    assert.equal(acknowledge(undefined, first)._tag, "Missing");
    const saved = acknowledge(null, first);
    assert.deepEqual(saved, { _tag: "First", ack: first });
    const retry = acknowledge(saved.ack, first + delta);
    assert.deepEqual(retry, { _tag: "Repeated", ack: first });
    assert.deepEqual(acknowledge(retry.ack, first - delta), retry);
  }),
);

propTest(
  "subscription deadline preempts a later retry and renewal re-arms pending work",
  { seed: 732, maxRuns: 100, failureDir: "none" },
  property(
    gen.int({ min: 1, max: 100_000 }),
    gen.int({ min: 0, max: 1 }),
    gen.int({ min: 1, max: 3000 }),
    (start, mode, delay) => {
      const end = verifiedUntil(start, mode === 1);
      assert.equal(end - start, mode === 1 ? 3500 : 604_800_000);
      assert.deepEqual(nextWakeup(null, null, start), { _tag: "Idle", at: null });
      const retry = end + delay;
      assert.deepEqual(nextWakeup(retry, end, start), { _tag: "Expire", at: end });
      assert.deepEqual(nextWakeup(end, end, start), { _tag: "Expire", at: end });
      assert.deepEqual(nextWakeup(retry, end, end), { _tag: "Expire", at: end + 1 });
      const renewed = verifiedUntil(end - 1, mode === 1);
      assert.deepEqual(nextWakeup(retry, renewed, end), { _tag: "Deliver", at: retry });
      assert.deepEqual(nextWakeup(retry, renewed, retry), { _tag: "Deliver", at: retry + 1 });
      assert.deepEqual(nextWakeup(null, null, retry), { _tag: "Idle", at: null });
    },
  ),
);

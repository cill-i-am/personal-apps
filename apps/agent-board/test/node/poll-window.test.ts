import { strict as assert } from "node:assert";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { admitPoll } from "../../src/poll-window.ts";
import type { PollWindow } from "../../src/poll-window.ts";

propTest(
  "a blocked poll does not extend the window",
  { seed: 170_425, maxRuns: 40, failureDir: "none" },
  property(gen.int({ min: 0, max: 100_000 }), gen.int({ min: 0, max: 9999 }), (start, elapsed) => {
    let state: PollWindow | undefined;
    for (let i = 0; i < 20; i += 1) {
      const step = admitPoll(state, i === 0 ? start : start + elapsed);
      assert.equal(step._tag, i === 0 ? "Start" : "Admit");
      state = step.window;
    }
    assert.deepEqual(admitPoll(state, start + elapsed), {
      _tag: "Limited",
      retryAfterMs: 10_000 - elapsed,
    });
    assert.deepEqual(admitPoll(state, start + 9999), { _tag: "Limited", retryAfterMs: 1 });
    assert.deepEqual(admitPoll(state, start + 10_000), {
      _tag: "Start",
      window: { since: start + 10_000, count: 1 },
    });
  }),
);

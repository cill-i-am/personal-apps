import { strict as assert } from "node:assert";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { decideSend, decideTask } from "../../src/message.ts";

propTest(
  "same-key replay compares every field and confines historical audiences to broadcasts",
  { seed: 671, maxRuns: 64, failureDir: "none" },
  property(gen.int({ min: 1, max: 9999 }), gen.int({ min: 0, max: 1 }), (serial, mode) => {
    const id = `message-${serial}`;
    const message = {
      text: id,
      recipients: ["actorB"],
      topic: mode === 0 ? ("household" as const) : ("all-agents" as const),
      replyTo: null,
      attachments: ["attachment"],
      kind: "task" as const,
    };
    const stored = { id, fingerprint: JSON.stringify(message) };
    assert.deepEqual(decideSend(undefined, message), {
      _tag: "Insert",
      fingerprint: stored.fingerprint,
    });
    assert.deepEqual(decideSend(stored, message), { _tag: "Replay", id });
    for (const change of [
      { text: "other" },
      { recipients: ["actorC"] },
      { topic: null },
      { replyTo: "parent" },
      { attachments: [] },
      { kind: "note" as const },
    ]) {
      assert.equal(decideSend(stored, { ...message, ...change })._tag, "Conflict");
    }
    const previous = {
      id,
      fingerprint: JSON.stringify({ ...message, recipients: ["actorB", "intruder"] }),
    };
    assert.equal(decideSend(previous, message)._tag, mode === 0 ? "Conflict" : "Replay");
  }),
);

propTest(
  "task lease expires at its deadline and a completed task stays terminal",
  { seed: 203, maxRuns: 100, failureDir: "none" },
  property(gen.int({ min: 100, max: 300_000 }), gen.int({ min: 1, max: 1000 }), (leaseMs, now) => {
    const claim = { _tag: "Claim" as const, actor: "actorB", leaseMs };
    const complete = { _tag: "Complete" as const, actor: "actorB", token: "generation-one" };
    const ready = { state: "ready", holder: null, token: null, until: null };
    const grant = decideTask(ready, claim, now);
    assert.deepEqual(grant, { _tag: "Grant", holder: claim.actor, until: now + leaseMs });
    const lease = {
      state: "claimed",
      holder: grant.holder,
      until: grant.until,
      token: complete.token,
    };
    const before = lease.until - 1;
    assert.equal(decideTask(lease, claim, before)._tag, "Reject");
    assert.equal(decideTask(lease, complete, before)._tag, "Complete");
    assert.equal(decideTask(lease, { ...complete, actor: "actorC" }, before)._tag, "Reject");
    assert.equal(
      decideTask(lease, { ...complete, token: "generation-two" }, before)._tag,
      "Reject",
    );
    assert.equal(decideTask(lease, complete, lease.until)._tag, "Reject");
    assert.equal(decideTask(lease, claim, lease.until)._tag, "Grant");
    const terminal = { ...ready, state: "complete" };
    assert.equal(decideTask(terminal, claim, lease.until)._tag, "Reject");
    assert.equal(decideTask(terminal, complete, lease.until)._tag, "Reject");
  }),
);

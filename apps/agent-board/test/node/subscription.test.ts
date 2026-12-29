import { strict as assert } from "node:assert";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { verifyChallenge, decideSubscription } from "../../src/subscription.ts";

propTest(
  "subscription proof authorizes only the verified identity and scoped removal",
  { seed: 249, maxRuns: 48, failureDir: "none" },
  property(gen.int({ min: 1, max: 1000 }), gen.int({ min: 0, max: 1 }), (serial, mode) => {
    const id = `candidate-${serial}`;
    const challenge = `fixture-${serial}`;
    const other = `other-${serial}`;
    const reply = { challenge };
    const proof = verifyChallenge(id, false, true, challenge, reply);
    assert.deepEqual(proof, { _tag: "Verified", id, renewal: false });
    assert.equal(verifyChallenge(id, false, false, challenge, reply)._tag, "InvalidProof");
    const invalid = mode === 0 ? { challenge: other } : { challenge, extra: true };
    assert.equal(verifyChallenge(id, false, true, challenge, invalid)._tag, "InvalidProof");
    assert.equal(decideSubscription(undefined, proof), "Commit");
    const renewal = verifyChallenge(id, true, true, challenge, reply);
    assert.equal(renewal._tag, "Verified");
    assert.equal(decideSubscription(undefined, renewal), "Conflict");
    assert.equal(decideSubscription(id, renewal), "Commit");
    assert.equal(decideSubscription(id, proof), "Commit");
    assert.equal(decideSubscription(other, proof), "Conflict");
    const remove = { _tag: "Unsubscribe" as const, id };
    assert.equal(decideSubscription(other, remove), "NotFound");
    assert.equal(decideSubscription(id, remove), "Remove");
    assert.equal(decideSubscription(undefined, remove), "NotFound");
  }),
);

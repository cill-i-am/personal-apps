import { strict as assert } from "node:assert";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { ownerSession, registrationStep } from "../../src/owner.ts";

const session = (id: string, createdAt: number) => ({
  user: { id },
  session: { createdAt: new Date(createdAt) },
});
propTest(
  "only a fresh owner may skip the enrollment check",
  { seed: 3481, maxRuns: 40, failureDir: "none" },
  property(gen.int({ min: 1, max: 100_000 }), gen.int({ min: 1, max: 299_999 }), (start, delay) => {
    const owner = session("board-owner", start);
    const step = (time: number) => registrationStep(ownerSession(owner, time));
    assert.equal(registrationStep(ownerSession(null, start)), "CheckEnrollment");
    assert.equal(registrationStep(ownerSession(session("other", start), start)), "CheckEnrollment");
    assert.equal(step(start - 1), "Reauthenticate");
    assert.equal(step(start), "AddPasskey");
    assert.equal(step(start + delay), "AddPasskey");
    assert.equal(step(start + 300_000), "Reauthenticate");
    const renewed = session("board-owner", start + 300_000);
    assert.equal(registrationStep(ownerSession(renewed, start + 300_000)), "AddPasskey");
    assert.equal(
      registrationStep(ownerSession(session("board-owner", Number.NaN), start)),
      "Reauthenticate",
    );
  }),
);

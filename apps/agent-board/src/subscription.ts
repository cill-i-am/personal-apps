import type { Data } from "effect";

type SubscriptionEvent = Data.TaggedEnum<{
  Verified: { id: string; renewal: boolean };
  Unsubscribe: { id: string };
}>;

type Proof = Extract<SubscriptionEvent, { _tag: "Verified" }> | { _tag: "InvalidProof" };

export const verifyChallenge: (
  id: string,
  renewal: boolean,
  ok: boolean,
  challenge: string,
  proof: unknown,
) => Proof = (id, renewal, ok, challenge, proof) =>
  ok && JSON.stringify(proof) === JSON.stringify({ challenge })
    ? { _tag: "Verified", id, renewal }
    : { _tag: "InvalidProof" };

export const decideSubscription = (currentId: string | undefined, event: SubscriptionEvent) => {
  if (event._tag === "Unsubscribe") {
    return currentId === event.id ? "Remove" : "NotFound";
  }
  if (currentId === undefined) {
    return event.renewal ? "Conflict" : "Commit";
  }
  return currentId === event.id ? "Commit" : "Conflict";
};

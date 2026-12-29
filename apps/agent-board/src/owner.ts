import type { Data } from "effect";

export const ownerId = "board-owner";
export const ownerFreshAgeSeconds = 300;
type OwnerSession = Data.TaggedEnum<{
  Absent: object;
  Fresh: { until: number };
  Stale: object;
}>;
export const ownerSession: (
  active: { user: { id: string }; session: { createdAt: Date } } | null,
  now: number,
) => OwnerSession = (active, now) => {
  if (active?.user.id !== ownerId) {
    return { _tag: "Absent" };
  }
  const start = new Date(active.session.createdAt).getTime();
  const until = start + ownerFreshAgeSeconds * 1000;
  return now >= start && now < until ? { _tag: "Fresh", until } : { _tag: "Stale" };
};
const registrationSteps = {
  Absent: "CheckEnrollment",
  Fresh: "AddPasskey",
  Stale: "Reauthenticate",
} as const;
export const registrationStep = (state: OwnerSession) => registrationSteps[state._tag];

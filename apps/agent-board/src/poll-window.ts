import type { Data } from "effect";

export const RATE_MAX = 20;
const duration = 10_000;
export interface PollWindow {
  since: number;
  count: number;
}
type PollStep = Data.TaggedEnum<{
  Start: { window: PollWindow };
  Admit: { window: PollWindow };
  Limited: { retryAfterMs: number };
}>;
export const admitPoll: (window: PollWindow | undefined, now: number) => PollStep = (
  window,
  now,
) => {
  if (!window || now - window.since >= duration) {
    return { _tag: "Start", window: { since: now, count: 1 } };
  }
  if (window.count >= RATE_MAX) {
    return { _tag: "Limited", retryAfterMs: Math.max(1, duration - (now - window.since)) };
  }
  return { _tag: "Admit", window: { since: window.since, count: window.count + 1 } };
};

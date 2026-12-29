import type { Data } from "effect";

type Acknowledgement = Data.TaggedEnum<{
  Missing: { ack: undefined };
  First: { ack: number };
  Repeated: { ack: number };
}>;

export const acknowledge: (stored: number | null | undefined, now: number) => Acknowledgement = (
  stored,
  now,
) => {
  if (stored === undefined) {
    return { _tag: "Missing", ack: undefined };
  }
  return stored === null ? { _tag: "First", ack: now } : { _tag: "Repeated", ack: stored };
};

export const verifiedUntil = (now: number, sink: boolean) =>
  now + (sink ? 3500 : 7 * 24 * 60 * 60 * 1000);

type Wakeup = Data.TaggedEnum<{
  Idle: { at: null };
  Expire: { at: number };
  Deliver: { at: number };
}>;

export const nextWakeup: (due: number | null, expires: number | null, now: number) => Wakeup = (
  due,
  expires,
  now,
) => {
  if (due === null || expires === null) {
    return { _tag: "Idle", at: null };
  }
  if (expires <= due) {
    return { _tag: "Expire", at: Math.max(now + 1, expires) };
  }
  return { _tag: "Deliver", at: Math.max(now + 1, due) };
};

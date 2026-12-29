import type { Data } from "effect";

export type Delivery = Data.TaggedEnum<{
  Pending: { attempt: number; nextAt: number };
  Delivered: { attempt: number };
  Failed: { attempt: number };
  Expired: { attempt: number };
}>;

type DeliveryEvent =
  | { _tag: "Expire" }
  | { _tag: "Accepted" }
  | { _tag: "Retry"; now: number; sink: boolean };

export const transition: (state: Delivery, event: DeliveryEvent) => Delivery = (state, event) => {
  if (state._tag !== "Pending") {
    return state;
  }
  if (event._tag === "Expire") {
    return { _tag: "Expired", attempt: state.attempt };
  }
  const attempt = state.attempt + 1;
  if (event._tag === "Accepted") {
    return { _tag: "Delivered", attempt };
  }
  if (!event.sink && attempt >= 8) {
    return { _tag: "Failed", attempt };
  }
  const delay = event.sink
    ? Math.min(800, 100 * 2 ** attempt)
    : Math.min(60_000, 1000 * 2 ** attempt);
  return { _tag: "Pending", attempt, nextAt: event.now + delay };
};

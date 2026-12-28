import { add } from "./domain.ts";
import type { Parcel } from "./domain.ts";

export const scan = (all: Parcel[], days = 30) => {
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw new Error("Invalid lookback");
  }
  const cutoff = Date.parse("2026-03-03T12:00:00Z") - days * 86_400_000;
  const messages = [
    { at: "2026-03-01T10:00:00Z", status: "ordered", detail: "Order received" },
    { at: "2026-03-03T10:00:00Z", status: "shipped", detail: "Dispatched" },
  ];
  const ids = new Set<string>();
  for (const event of messages) {
    if (Date.parse(event.at) >= cutoff) {
      ids.add(
        add(
          all,
          {
            merchant: "Amazon Demo",
            orderId: "MAIL-DEMO-1",
            carrier: "amazon",
            expectedDate: "2026-03-05",
            event,
          },
          "gmail_fixture",
        ).id,
      );
    }
  }
  return [...ids];
};

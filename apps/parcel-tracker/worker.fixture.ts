import type { Store } from "./store.ts";
import type { Rules, Get } from "./app/mail.ts";
import type { Miniflare } from "miniflare";
import { add } from "./app/domain.ts";
import type { New, Parcel } from "./app/domain.ts";

export const statements =
  (database: () => Awaited<ReturnType<Miniflare["getD1Database"]>>) =>
  async (sql: string, ...args: unknown[]) =>
    await database()
      .prepare(sql)
      .bind(...args)
      .run();
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

export const seedBoard = (rows: Parcel[]) => {
  const row = (merchant: string, status: string, fields: Omit<New, "merchant" | "event">) =>
    add(rows, {
      merchant,
      dataset: "personal",
      event: {
        status,
        at: new Date(Date.now() - 86_400_000).toISOString(),
        source: "email_manual",
        detail: status,
      },
      ...fields,
    });
  row("North Studio", "ordered", { orderId: "DEMO-1", expectedDate: day(2) });
  row("River Supply", "shipped", {
    orderId: "DEMO-2",
    expectedDate: day(-1),
    carrier: "dpd_ie",
  });
  row("Birch & Co", "return_pending", {
    orderId: "DEMO-3",
    direction: "outbound_return",
    currency: "EUR",
    expectedRefund: 42,
    deadline: day(4),
  });
  row("Linen House", "delivered", { orderId: "DEMO-4", carrier: "an_post" });
};
export const discoveryMailbox = (clock: number) => async (url: string) =>
  await Promise.resolve(
    url.includes("?q=")
      ? {
          messages: [{ id: "fixtureA" }, { id: "fixtureB" }, { id: "fixtureC" }],
        }
      : {
          id: new URL(url).pathname.split("/").at(-1),
          internalDate: String((clock - 50) * 1000),
          payload: {
            mimeType: "text/plain",
            headers: [
              { name: "From", value: "robot@example.invalid" },
              {
                name: "Authentication-Results",
                value: "mx.google.com; dmarc=pass header.from=example.invalid",
              },
              { name: "Subject", value: "Order confirmed" },
            ],
            body: {
              data: Buffer.from(
                `Order #DEMO-77${url.includes("fixtureC") ? "" : "\nCarrier: Example Express"}`,
              ).toString("base64url"),
            },
          },
        },
  );
export const newRows = () => {
  const rows: Parcel[] = [];
  return rows;
};
export const reconcileWindow =
  (store: Store, rules: Rules, end: number) =>
  async (get: Get, time = end) =>
    await store.reconcile(get, rules, time);

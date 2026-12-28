import { z } from "zod";
import { add } from "./app/domain.ts";
import type { Parcel } from "./app/domain.ts";
import type { Store } from "./store.ts";

const id = z.uuid();
const stamp = z.iso.datetime();
const day = z.iso.date().nullable();
const ref = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{2,80}$/u)
  .nullable();
const schema = z
  .array(
    z.object({
      dataset: z.literal("personal"),
      id,
      merchant: z.string().regex(/^[\p{L}0-9 &'’.-]{1,60}$/u),
      orderId: ref,
      trackingId: ref,
      carrier: z.enum(["generic", "dpd_ie", "amazon", "an_post"]),
      direction: z.enum(["outbound_return", "inbound"]),
      originalId: id.nullable(),
      expectedDate: day,
      deadline: day,
      postagePaid: z.number().nullable(),
      expectedRefund: z.number().nullable(),
      currency: z
        .string()
        .regex(/^[A-Z]{3}$/u)
        .nullable(),
      createdAt: stamp,
      updatedAt: stamp,
      closedAt: z.null(),
      events: z
        .array(
          z.object({
            id,
            at: stamp,
            source: z.literal("email_manual"),
            status: z.enum([
              "ordered",
              "shipped",
              "out_for_delivery",
              "delivered",
              "return_pending",
            ]),
          }),
        )
        .length(1),
    }),
  )
  .length(4);
export const project = (input: unknown) => {
  const records = schema.safeParse(input);
  if (!records.success) {
    throw new Error("Review normalized source shape");
  }
  const rows: Parcel[] = [];
  for (const r of records.data.toSorted((a, b) => a.direction.localeCompare(b.direction))) {
    const [e] = r.events;
    if (!e) {
      throw new Error("Missing source event");
    }
    if (rows.some((p) => p.id === r.id || p.events[0]?.id === e.id)) {
      throw new Error("Duplicate source keys");
    }
    const p = add(rows, {
      dataset: r.dataset,
      merchant: r.merchant,
      carrier: r.carrier,
      ...(r.orderId === null ? {} : { orderId: r.orderId }),
      ...(r.trackingId === null ? {} : { trackingId: r.trackingId }),
      direction: r.direction,
      ...(r.originalId === null ? {} : { originalId: r.originalId }),
      ...(r.expectedDate === null ? {} : { expectedDate: r.expectedDate }),
      ...(r.deadline === null ? {} : { deadline: r.deadline }),
      ...(r.postagePaid === null ? {} : { postagePaid: r.postagePaid }),
      ...(r.expectedRefund === null ? {} : { expectedRefund: r.expectedRefund }),
      ...(r.currency === null ? {} : { currency: r.currency }),
      event: { status: e.status, at: e.at, source: e.source, detail: e.status },
    });
    p.id = r.id;
    const [initial] = p.events;
    if (!initial) {
      throw new Error("Missing imported event");
    }
    initial.id = e.id;
    p.createdAt = r.createdAt;
    p.updatedAt = r.updatedAt;
  }
  if (rows.length !== 4 || rows.filter((p) => p.direction === "outbound_return").length !== 1) {
    throw new Error("Review identity collision or changed source");
  }
  return rows;
};
export const initialLoad = async (store: Pick<Store, "load" | "save">, source: unknown) => {
  const rows = project(source);
  const { book, version } = await store.load();
  if (version !== 0) {
    throw new Error("Destination already populated");
  }
  book.rows = rows;
  const expected = JSON.stringify(rows);
  await store.save(book, 0);
  const loadResult = await store.load();
  const actual = loadResult.book.rows;
  if (JSON.stringify(actual) !== expected) {
    throw new Error("Verify destination before proceeding");
  }
  return actual.length;
};

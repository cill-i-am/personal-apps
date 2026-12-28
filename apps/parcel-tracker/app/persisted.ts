import { z } from "zod";
import { Data } from "effect";
import { registry } from "./adapters.ts";
import { states } from "./domain.ts";
import type { Parcel } from "./domain.ts";
import type { State } from "./mail.ts";

export const StorageFailure = Data.TaggedError("StorageFailure");
const string = z.string();
const nullable = string.nullable();
export const statusSchema = z.enum(states);
const entry = z.object({
  id: string,
  at: string,
  status: statusSchema,
  detail: string,
  source: string,
  corrects: string.exactOptional(),
  amount: z.number().exactOptional(),
});
export const parcelSchema: z.ZodType<Parcel> = z.object({
  dataset: string.exactOptional(),
  id: string,
  merchant: string,
  description: string,
  direction: string,
  originalId: nullable,
  orderId: nullable,
  carrier: string.refine((name) => registry.has(name)),
  trackingId: nullable,
  manualUrl: nullable,
  expectedDate: nullable,
  deadline: nullable,
  currency: nullable,
  postagePaid: z.number().nullable(),
  expectedRefund: z.number().nullable(),
  createdAt: string,
  updatedAt: string,
  closedAt: nullable,
  reason: nullable,
  auto: z.boolean(),
  events: z.array(entry).refine((events) => {
    const corrected = new Set(events.map((e) => e.corrects));
    return events.some((e) => !corrected.has(e.id));
  }),
});
const candidate = z.object({
  name: string,
  source: z.enum(["IKEA", "Harry Corry", "Amazon", "Scatter Box", "DPD", "An Post"]),
});
export const stateSchema: z.ZodType<State> = z.object({
  through: z.int().exactOptional(),
  end: z.int().exactOptional(),
  seen: z.record(string, z.number()),
  review: z.record(string, z.object({ reason: string, when: z.number() })),
  candidates: z.record(string, candidate).exactOptional(),
});
export const validate: <T>(value: unknown, schema: z.ZodType<T>) => asserts value is T = (
  value,
  schema,
) => {
  if (!schema.safeParse(value).success) {
    throw new StorageFailure(undefined);
  }
};
export const decode = <T>(body: string, schema: z.ZodType<T>) => {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new StorageFailure(undefined);
  }
  validate(value, schema);
  return value;
};

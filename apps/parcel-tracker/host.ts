import { executorStorage } from "./fixture-db.ts";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { hostContext, createAppHandler } from "apps/host";
import app from "./app/index.ts";

import { z } from "zod";

const text = z.string();
const nullable = text.nullable();
const event = z.looseObject({
  id: text,
  status: text,
  at: text,
  detail: text,
  source: text,
  amount: z.number().optional(),
  corrects: text.optional(),
});
const parcel = z.looseObject({
  id: text,
  merchant: text,
  status: text,
  orderId: nullable,
  description: text,
  carrier: text,
  trackingId: nullable,
  trackingUrl: nullable,
  expectedDate: nullable,
  originalId: nullable,
  originalOrderId: nullable,
  expectedRefund: z.number().nullable(),
  postagePaid: z.number().nullable(),
  deadline: nullable,
  currency: nullable,
  reason: nullable,
  updatedAt: text,
  createdAt: text,
  auto: z.boolean(),
  deliveredAt: nullable,
  closedAt: nullable,
  overdue: z.boolean(),
  direction: text,
  dataset: text,
  events: z.array(event),
  refund: z
    .looseObject({ status: text, amount: z.number().nullable(), landedAt: nullable })
    .nullable(),
});
const refresh = z.looseObject({
  id: text,
  ok: z.boolean(),
  summary: text,
  status: text,
  changed: z.boolean().optional(),
});
const toolInfo = z.looseObject({
  name: text,
  schedules: z
    .array(z.looseObject({ timing: z.looseObject({ milliseconds: z.number() }) }))
    .optional(),
});
const value = z
  .looseObject({
    id: text,
    ok: z.boolean(),
    changed: z.boolean(),
    status: text,
    tools: z.array(toolInfo),
    summary: text,
    parcel,
    parcels: z.array(parcel),
    results: z.array(refresh),
    addedEvents: z.number(),
    ids: z.array(text),
    processed: z.number(),
    flagged: z.number(),
    through: z.number().nullable(),
    retryEnd: z.number().nullable(),
    review: z.array(z.looseObject({ reason: text, when: z.number() })),
  })
  .partial();
const responseSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value, error: z.never().optional() }),
  z.looseObject({
    ok: z.literal(false),
    value: z.never().optional(),
    error: z.looseObject({ _tag: text, message: text.optional() }),
  }),
]);

export const session = (legacy: { id: string }[] = [], definition = app) => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("app/migrations/0001_parcels.sql", "utf-8"));
  db.exec(readFileSync("app/migrations/0002_mail.sql", "utf-8"));
  for (const row of legacy) {
    db.prepare("INSERT INTO parcels(id,body) VALUES(?,?)").run(row.id, JSON.stringify(row));
  }
  const storage = executorStorage(db);
  const handle = createAppHandler(definition);
  return async (
    tool?: string,
    input: object = {},
    approved: boolean | { tool: string; input: object } = false,
  ) => {
    const body = (tool ?? "") ? { operation: "call", tool, input } : { operation: "inspect" };
    const req = new Request("https://fixture.invalid", {
      method: "POST",
      body: JSON.stringify(body),
    });
    const exact = approved === true && tool !== undefined ? { tool, input } : undefined;
    const response = await handle(req, {
      ...hostContext(
        { app: {}, user: { mailbox: [] } },
        typeof approved === "boolean" ? exact : approved,
      ),
      storage,
      files: ["0002_mail.sql", "0001_parcels.sql"].map((name) => ({
        path: `migrations/${name}`,
        content: readFileSync(`app/migrations/${name}`, "utf-8"),
      })),
    });
    return responseSchema.parse(await response.json());
  };
};

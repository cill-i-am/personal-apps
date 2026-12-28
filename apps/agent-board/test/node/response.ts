import { Schema } from "effect";
import { strict as assert } from "node:assert";

export const checked = <S extends Schema.Constraint>(schema: S, value: unknown) => {
  if (!Schema.is(schema)(value)) {
    throw new TypeError(`Unexpected fixture result: ${JSON.stringify(value)}`);
  }
  return value;
};
export const first = <T>(values: readonly T[], index = 0) => {
  const value = values[index];
  assert.notEqual(value, undefined);
  if (value === undefined) {
    throw new Error(`Missing item at ${index}`);
  }
  return value;
};
const rpcBody = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
});
export const rpcEnvelope = (value: unknown) => checked(rpcBody, value);
export const rpcSuccess = <S extends Schema.Constraint>(schema: S, value: unknown) =>
  checked(schema, rpcEnvelope(value).result);
export const rpcFailure = (value: unknown) =>
  checked(
    Schema.Struct({
      code: Schema.Number,
      message: Schema.String,
      data: Schema.optional(Schema.Unknown),
    }),
    rpcEnvelope(value).error,
  );
const content = Schema.Struct({ structuredContent: Schema.Struct({ result: Schema.Unknown }) });
export const toolResult = <S extends Schema.Constraint>(schema: S, value: unknown) =>
  checked(schema, rpcSuccess(content, value).structuredContent.result);
const Id = Schema.Struct({ id: Schema.String });
const Message = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  reply_to: Schema.NullOr(Schema.String),
  acknowledgedAt: Schema.NullOr(Schema.Number),
  attachments: Schema.Array(Schema.Unknown),
});
const MessageStub = Schema.Struct({ id: Schema.String });
export const Lease = Schema.Struct({ token: Schema.String, until: Schema.Number });
export const EventOccurrence = Schema.Struct({
  eventId: Schema.String,
  data: Schema.Struct({ message_id: Schema.String }),
});
export const Poll = Schema.Struct({
  cursor: Schema.String,
  events: Schema.Array(EventOccurrence),
  hasMore: Schema.Boolean,
  truncated: Schema.Boolean,
  nextPollMs: Schema.Number,
});
export const Subscription = Schema.Struct({ id: Schema.String, refreshBefore: Schema.String });
export const Initialize = Schema.Struct({
  capabilities: Schema.Struct({ events: Schema.Unknown }),
});
export const EventCatalog = Schema.Struct({
  events: Schema.Array(
    Schema.Struct({ name: Schema.String, delivery: Schema.Array(Schema.String) }),
  ),
});
export const ToolCatalog = Schema.Struct({
  tools: Schema.Array(Schema.Struct({ name: Schema.String, inputSchema: Schema.Unknown })),
});
export const Webhook = Schema.Union([
  Schema.Struct({ type: Schema.Literal("verification"), challenge: Schema.String }),
  Schema.Struct({
    eventId: Schema.String,
    name: Schema.String,
    data: Schema.Struct({ message_id: Schema.String }),
  }),
]);
export const toolSchemas = {
  send_message: Schema.Struct({ id: Schema.String, repeated: Schema.Boolean }),
  read_message: Message,
  list_inbox: Schema.Array(MessageStub),
  acknowledge: Schema.Struct({ ack: Schema.Number }),
  upload_attachment: Id,
  get_attachment: Schema.Struct({ id: Schema.String, title: Schema.String, text: Schema.String }),
  claim_task: Lease,
  complete_task: Schema.Struct({ complete: Schema.Boolean }),
};

export const serial = async <T>(
  values: readonly T[],
  operation: (value: T) => Promise<unknown>,
) => {
  const run: (index: number) => Promise<void> = async (index) => {
    if (index >= values.length) {
      return;
    }
    await operation(first(values, index));
    await run(index + 1);
  };
  await run(0);
};

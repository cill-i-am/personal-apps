import { Schema } from "effect";

export const StackContract = Schema.Struct({
  workerName: Schema.String,
  stateWorkerName: Schema.String,
  authDatabase: Schema.String,
  attachmentBucket: Schema.String,
  origin: Schema.String,
  stage: Schema.Literal("preview"),
  actorRegistry: Schema.String,
});

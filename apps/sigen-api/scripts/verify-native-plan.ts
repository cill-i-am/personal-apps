import assert from "node:assert/strict";
import { AlchemyContext, Stage } from "alchemy";
import { stripUnresolved } from "alchemy/Diff";
import * as Plan from "alchemy/Plan";
import type { ProviderService } from "alchemy/Provider";
import { encodeState, inMemoryState, reviveState } from "alchemy/State";
import type { UpdatedResourceState } from "alchemy/State";
import { Context, Effect, Schema } from "effect";
import type { Target } from "./private-release.js";
import { requireSafePlan } from "./private-release.js";
import { synthesize, syntheticEnvironment } from "./synthetic-worker.js";

const account = "a".repeat(32);
const version = "08000000-0000-4000-8000-000000000000";
const target: Target = {
  stack: "SigenApi",
  worker: "sigen-api",
  origin: "https://sigen-api.invalid",
  namespaceBinding: "SigenAccountObject",
  namespaceId: "b".repeat(32),
  secretNames: Object.keys(syntheticEnvironment),
  limiter: { name: "SIGEN_OWNER_LIMIT", namespaceId: "12345", simple: { limit: 30, period: 60 } },
};
const type = "Cloudflare.Worker";
const forbidden = () => Effect.die("No provider I/O allowed");
const plan = async (
  stack: Effect.Success<ReturnType<typeof synthesize>>,
  prior: UpdatedResourceState,
  action: "noop" | "update",
) => {
  const stub: ProviderService = {
    list: forbidden,
    reconcile: forbidden,
    delete: forbidden,
    diff: () => Effect.succeed({ action }),
  };
  return await Effect.runPromise(
    Plan.make({ ...stack, output: undefined }).pipe(
      Effect.provideService(Context.Service<ProviderService>(type), {
        ...stub,
        modes: { live: Effect.succeed(stub), local: forbidden() },
      }),
      Effect.provideService(Stage, "prod"),
      Effect.provideService(AlchemyContext, {
        adopt: false,
        dev: false,
        dotAlchemy: ".alchemy-synthetic-unused",
        updateStateStore: false,
      }),
      Effect.provide(inMemoryState({ SigenApi: { prod: { SigenApi: prior } } })),
      Effect.scoped,
    ),
  );
};
const stack = await Effect.runPromise(synthesize());
const base: UpdatedResourceState = {
  fqn: target.stack,
  logicalId: target.stack,
  resourceType: type,
  instanceId: "fixture",
  namespace: undefined,
  downstream: [],
  providerVersion: 1,
  providerMode: "live",
  status: "updated",
  props: {},
  bindings: [],
  attr: {
    workerName: target.worker,
    versionId: version,
    url: target.origin,
    accountId: account,
    secretNames: target.secretNames,
    routes: [],
    crons: [],
    durableObjectNamespaces: { SigenAccountObject: target.namespaceId },
  },
};
const initial = await plan(stack, base, "update");
const first = initial.resources[target.stack];
assert.ok(first?.action === "update");
const props: unknown = first.props;
const persisted: unknown = JSON.parse(
  JSON.stringify(
    encodeState(
      stripUnresolved({
        props,
        bindings: first.bindings.map(({ sid, data }) => {
          const payload: unknown = data;
          return { sid, data: payload };
        }),
      }),
    ),
  ),
  reviveState,
);
const prior = Schema.decodeUnknownSync(
  Schema.Struct({
    props: Schema.Record(Schema.String, Schema.Unknown),
    bindings: Schema.mutable(
      Schema.Array(Schema.Struct({ sid: Schema.String, data: Schema.Unknown })),
    ),
  }),
)(persisted);
const snapshot = { ...base, ...prior };
const verify = async (action: "noop" | "update") => {
  const native = await plan(stack, snapshot, action);
  const projected = { stack, native, ...Plan.describePlan(native) };
  assert.equal(projected.resources[0]?.providerMode, "live");
  assert.equal(requireSafePlan(projected, target, account, version), action);
  assert.throws(
    () =>
      requireSafePlan(
        projected,
        { ...target, limiter: { ...target.limiter, namespaceId: "54321" } },
        account,
        version,
      ),
    /namespace mismatch/u,
  );
};
await verify("noop");
await verify("update");

const missingLimit = {
  ...snapshot,
  bindings: snapshot.bindings.filter(({ sid }) => sid !== target.limiter.name),
};
const drifted = await plan(stack, missingLimit, "update");
const driftRows = Plan.describePlan(drifted);
assert.equal(
  driftRows.resources[0]?.bindings.find(({ sid }) => sid === target.limiter.name)?.action,
  "create",
);
assert.throws(
  () => requireSafePlan({ stack, native: drifted, ...driftRows }, target, account, version),
  /no binding changes/u,
);

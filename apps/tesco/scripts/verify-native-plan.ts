import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { NodeServices } from "@effect/platform-node";
import { AlchemyContext, Stage } from "alchemy";
import { stripUnresolved } from "alchemy/Diff";
import * as Plan from "alchemy/Plan";
import type { ProviderService } from "alchemy/Provider";
import { encodeState, inMemoryState, reviveState } from "alchemy/State";
import type { UpdatedResourceState } from "alchemy/State";
import { ConfigProvider, Context, Effect, Redacted, Schema } from "effect";
import * as synthetic from "./synthetic-stack-layers.js";

import { requireSyntheticUpdate } from "./tesco-plan-guard.js";

const env = {
  TESCO_EXECUTOR_TOKEN_SHA256: "a".repeat(64),
  TESCO_OPERATOR_TOKEN_SHA256: "b".repeat(64),
  TESCO_SESSION_ENCRYPTION_KEY: "c".repeat(64),
};
const context = {
  adopt: false,
  dev: false,
  dotAlchemy: ".alchemy-synthetic-unused",
  updateStateStore: false,
};
const loadStack = async () => {
  const entry = new URL("../tesco.alchemy.ts", import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, parent, next) {
      if (parent.parentURL === entry && specifier === "@alchemy.run/cloudflare") {
        return {
          shortCircuit: true,
          url: new URL("synthetic-stack-layers.ts", import.meta.url).href,
        };
      }
      return next(specifier, parent);
    },
  });
  try {
    const { default: definition } = await import("../tesco.alchemy.js");
    assert.ok(Object.is(definition.providers, synthetic.providers()));
    assert.ok(Object.is(definition.state, synthetic.state()));
    assert.equal(definition.secrets, undefined);
    assert.equal(definition.stackName, "TescoMcp");
    return definition;
  } finally {
    hooks.deregister();
  }
};
const definition = await loadStack();
const synthesize = async (stage: string) =>
  await Effect.runPromise(
    definition.pipe(
      Effect.provideService(Stage, stage),
      Effect.provideService(AlchemyContext, context),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
      Effect.provide(NodeServices.layer),
      Effect.scoped,
    ),
  );
await assert.rejects(synthesize("dev"), /requires --stage prod/u);
const { name, stage, resources, bindings, actions, output } = await synthesize("prod");
const stack = { name, stage, resources, bindings, actions, output };
const version = "08000000-0000-4000-8000-000000000000";
const type = "Cloudflare.Worker";
const forbidden = () => Effect.die("Provider I/O forbidden");
const plan = async (prior: UpdatedResourceState, action: "noop" | "update" = "update") => {
  const stub: ProviderService = {
    list: forbidden,
    reconcile: forbidden,
    delete: forbidden,
    diff: () => Effect.succeed({ action }),
  };
  return await Effect.runPromise(
    Plan.make(stack).pipe(
      Effect.provideService(Context.Service<ProviderService>(type), {
        ...stub,
        modes: { live: Effect.succeed(stub), local: forbidden() },
      }),
      Effect.provideService(Stage, "prod"),
      Effect.provideService(AlchemyContext, context),
      Effect.provide(inMemoryState({ TescoMcp: { prod: { TescoMcp: prior } } })),
      Effect.scoped,
    ),
  );
};
const base: UpdatedResourceState = {
  fqn: "TescoMcp",
  logicalId: "TescoMcp",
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
    workerName: "tesco-mcp",
    versionId: version,
    url: "https://tesco-mcp.invalid",
    accountId: "a".repeat(32),
    secretNames: Object.keys(env),
    routes: [],
    crons: [],
    durableObjectNamespaces: { TescoSessionObject: "b".repeat(32) },
  },
};
const initial = await plan(base);
const first = initial.resources["TescoMcp"];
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
const native = await plan(snapshot);
const node = native.resources["TescoMcp"];
assert.ok(node?.action === "update");

requireSyntheticUpdate(stack, native, version);
const reject = (candidate: unknown, label: string) => {
  assert.throws(
    () => {
      requireSyntheticUpdate(stack, candidate, version);
    },
    /Tesco/u,
    label,
  );
};
const other = await synthesize("prod");
assert.notEqual(other.resources["TescoMcp"], resources["TescoMcp"]);
assert.throws(() => {
  requireSyntheticUpdate(
    { ...stack, output: other.output },
    { ...native, output: other.output },
    version,
  );
}, /Tesco stack outputs/u);
reject(initial, "binding creation");
reject(await plan(snapshot, "noop"), "noop");
const withoutSession = await plan({
  ...snapshot,
  bindings: snapshot.bindings.filter(({ sid }) => sid !== "TescoSessionObject"),
});
assert.equal(
  Plan.describePlan(withoutSession).resources[0]?.bindings.find(
    ({ sid }) => sid === "TescoSessionObject",
  )?.action,
  "create",
);
reject(withoutSession, "recreate session namespace");
for (const rollback of [undefined, "", "18000000-0000-4000-8000-000000000000"]) {
  assert.throws(() => {
    requireSyntheticUpdate(stack, native, rollback);
  }, /rollback/u);
}
for (const patch of [
  { stage: "dev" },
  { name: "Other" },
  { actions: { extra: {} } },
  { bindings: {} },
  { bindings: { TescoMcp: [...(bindings["TescoMcp"] ?? []), { sid: "extra", data: {} }] } },
  { resources: { TescoMcp: { ...resources["TescoMcp"] } } },
  { output: { ...output, extra: true } },
  { output: { ...output, mcpUrl: output.workerName } },
  { output: { ...output, workerName: "tesco-mcp" } },
]) {
  assert.throws(() => {
    requireSyntheticUpdate({ ...stack, ...patch }, native, version);
  }, /Tesco/u);
}
for (const patch of [
  { destroy: true },
  { output: undefined },
  { output: { ...output, workerName: output.mcpUrl } },
  { output: { ...output, extra: true } },
  { selectedFqns: new Set(["TescoMcp"]) },
  { defaultMode: "local" },
  { resources: {} },
  { resources: { ...native.resources, extra: node } },
  { actions: { extra: {} } },
  { actionDeletions: { extra: {} } },
  { deletions: { extra: {} } },
]) {
  reject({ ...native, ...patch }, Object.keys(patch).join(","));
}
const rejectNode = (patch: Record<string, unknown>, label: string) => {
  reject({ ...native, resources: { TescoMcp: { ...node, ...patch } } }, label);
};
for (const action of ["create", "replace", "delete", "adopted", "noop"]) {
  rejectNode({ action }, action);
}
for (const patch of [
  { adopting: true },
  { deferredAdoption: { adopt: true } },
  { renamedFrom: ["previous"] },
  { mode: "local" },
  { drift: { missing: true } },
  { resource: { FQN: "other" } },
  { state: undefined },
]) {
  rejectNode(patch, Object.keys(patch).join(","));
}
const attr = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
  node.state.attr,
);
const rejectState = (patch: Record<string, unknown>, label: string) => {
  rejectNode({ state: { ...node.state, ...patch } }, label);
};
for (const patch of [
  { status: "updating" },
  { status: "replaced" },
  { providerMode: "local" },
  { instanceId: "other" },
  { fqn: "other" },
  { logicalId: "other" },
  { resourceType: "Other" },
  { bindings: [] },
  { props: {} },
]) {
  rejectState(patch, Object.keys(patch).join(","));
}
for (const patch of [
  { accountId: "c".repeat(32) },
  { workerName: "other" },
  { versionId: undefined },
  { url: "https://other.invalid" },
  { secretNames: [] },
  { routes: ["extra"] },
  { crons: ["extra"] },
  { durableObjectNamespaces: {} },
  { durableObjectNamespaces: { TescoSessionObject: "c".repeat(32) } },
  { durableObjectNamespaces: { TescoSessionObject: "b".repeat(32), extra: "c".repeat(32) } },
]) {
  rejectState({ attr: { ...attr, ...patch } }, Object.keys(patch).join(","));
}
const [limit, session] = node.bindings;
assert.ok(limit && session);
for (const action of ["create", "update", "delete"]) {
  rejectNode({ bindings: [limit, { ...session, action }] }, action);
}
rejectNode({ bindings: [limit, limit] }, "duplicate binding");
const bindingData = Schema.decodeUnknownSync(
  Schema.Struct({ bindings: Schema.Tuple([Schema.Record(Schema.String, Schema.Unknown)]) }),
);
const [sessionBinding] = bindingData(session.data).bindings;
for (const patch of [
  { className: "Other" },
  { scriptName: "other" },
  { transferredFrom: "other" },
  { hostNamespace: "other" },
]) {
  const data = { bindings: [{ ...sessionBinding, ...patch }] };
  rejectNode({ bindings: [limit, { ...session, data }] }, Object.keys(patch).join(","));
  rejectState(
    { bindings: [snapshot.bindings[0], { sid: session.sid, data }] },
    "prior session drift",
  );
}
rejectNode(
  {
    bindings: [
      {
        ...limit,
        data: { bindings: [{ ...bindingData(limit.data).bindings[0], namespaceId: "1" }] },
      },
      session,
    ],
  },
  "limiter drift",
);
const desired = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(node.props);
const secrets = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
  desired["env"],
);
for (const patch of [
  { workersDev: false },
  { name: "other" },
  { exports: {} },
  { routes: [] },
  { env: {} },
  { env: { ...secrets, TESCO_SESSION_ENCRYPTION_KEY: Redacted.make("changed") } },
]) {
  rejectNode({ props: { ...desired, ...patch } }, Object.keys(patch).join(","));
}

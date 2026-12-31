import { isOutput, isPropExpr, isResourceExpr } from "alchemy/Output";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Context, Effect, Option, Redacted, Schema } from "effect";

const worker = Schema.Literal("TescoMcp");
const type = Schema.Literal("Cloudflare.Worker");
const session = Schema.Literal("TescoSessionObject");
const limiter = Schema.Literal("TESCO_MCP_LIMIT");
const live = Schema.Literal("live");
const empty = Schema.Tuple([]);
const absent = Schema.optional(Schema.Undefined);
const identity = {
  fqn: worker,
  logicalId: worker,
  resourceType: type,
  namespace: absent,
  downstream: empty,
};
const secret = Schema.Redacted(Schema.String);
const config = {
  compatibility: Schema.Struct({
    date: Schema.Literal("2026-10-18"),
    flags: Schema.Tuple([Schema.Literal("nodejs_compat")]),
  }),
  main: Schema.Literal(
    path.relative(process.cwd(), fileURLToPath(new URL("../src/mcp/worker.ts", import.meta.url))),
  ),
  name: Schema.Literal("tesco-mcp"),
  observability: Schema.Struct({ enabled: Schema.Literal(false) }),
  workersDev: Schema.Literal(true),
  env: Schema.Struct({
    TESCO_SESSION_ENCRYPTION_KEY: secret,
    TESCO_EXECUTOR_TOKEN_SHA256: secret,
    TESCO_OPERATOR_TOKEN_SHA256: secret,
  }),
};
const kind = Schema.Literal("durableObject");
const handler = Schema.declare((v): v is (...args: never[]) => unknown => typeof v === "function");
const desired = Schema.Struct({
  ...config,
  exports: Schema.Struct({
    default: Schema.Struct({
      fetch: handler,
      tail: handler,
      trace: handler,
      tailStream: handler,
      scheduled: handler,
      test: handler,
      email: handler,
      queue: handler,
    }),
    TescoSessionObject: Schema.Struct({
      kind,
      constructor: Schema.declare(Effect.isEffect),
      services: Schema.declare(Context.isContext),
    }),
  }),
});
const saved = Schema.Struct({
  ...config,
  exports: Schema.Struct({
    default: Schema.Struct({}),
    TescoSessionObject: Schema.Struct({ kind }),
  }),
});
const limitData = Schema.Struct({
  bindings: Schema.Tuple([
    Schema.Struct({
      type: Schema.Literal("ratelimit"),
      name: limiter,
      namespaceId: Schema.Literal("61803"),
      simple: Schema.Struct({ limit: Schema.Literal(60), period: Schema.Literal(60) }),
    }),
  ]),
});
const sessionData = Schema.Struct({
  bindings: Schema.Tuple([
    Schema.Struct({
      type: Schema.Literal("durable_object_namespace"),
      name: session,
      className: session,
      scriptName: absent,
      hostNamespace: absent,
      transferredFrom: absent,
    }),
  ]),
});
const unchanged = { action: Schema.Literal("noop") };
const state = Schema.Struct({
  ...identity,
  instanceId: Schema.Literal("fixture"),
  providerVersion: Schema.Literal(1),
  providerMode: live,
  status: Schema.Literals(["created", "updated"]),
  props: saved,
  bindings: Schema.Tuple([
    Schema.Struct({ sid: limiter, data: limitData }),
    Schema.Struct({ sid: session, data: sessionData }),
  ]),
  attr: Schema.Struct({
    accountId: Schema.Literal("a".repeat(32)),
    workerName: config.name,
    url: Schema.Literal("https://tesco-mcp.invalid"),
    versionId: Schema.Literal("08000000-0000-4000-8000-000000000000"),
    routes: empty,
    crons: empty,
    secretNames: Schema.Array(Schema.String),
    durableObjectNamespaces: Schema.Struct({ TescoSessionObject: Schema.Literal("b".repeat(32)) }),
  }),
});
const update = Schema.Struct({
  action: Schema.Literal("update"),
  adopting: Schema.Literal(false),
  mode: live,
  downstream: empty,
  renamedFrom: absent,
  adoptionBlocked: absent,
  deferredAdoption: absent,
  provider: Schema.Struct({ list: handler, reconcile: handler, delete: handler, diff: handler }),
  resource: Schema.Unknown,
  props: desired,
  state,
  bindings: Schema.Tuple([
    Schema.Struct({ ...unchanged, sid: limiter, data: limitData }),
    Schema.Struct({ ...unchanged, sid: session, data: sessionData }),
  ]),
});
const none = Schema.Record(Schema.String, Schema.Never);
const outputs = Schema.Struct({ mcpUrl: Schema.Unknown, workerName: Schema.Unknown });
const pointsTo = (value: unknown, key: string, resource: unknown) =>
  isOutput(value) &&
  isPropExpr(value) &&
  value.identifier === key &&
  isResourceExpr(value.expr) &&
  value.expr.src === resource;
const plan = Schema.Struct({
  resources: Schema.Struct({ TescoMcp: update }),
  actions: none,
  deletions: none,
  actionDeletions: none,
  output: outputs,
  selectedFqns: absent,
  cycleMembers: Schema.declare((v): v is Set<never> => v instanceof Set && v.size === 0),
  defaultMode: live,
  destroy: Schema.optional(Schema.Literal(false)),
});
const declaration = Schema.Struct({
  Type: type,
  FQN: worker,
  LogicalId: worker,
  Namespace: absent,
  Adopt: absent,
  FormerFqns: absent,
  Mode: absent,
});
const stackShape = Schema.Struct({
  name: worker,
  stage: Schema.Literal("prod"),
  output: outputs,
  actions: none,
  resources: Schema.Struct({ TescoMcp: Schema.Unknown }),
  bindings: Schema.Struct({
    TescoMcp: Schema.Tuple([
      Schema.Struct({ sid: session, data: sessionData }),
      Schema.Struct({ sid: limiter, data: limitData }),
    ]),
  }),
});
const strict = { onExcessProperty: "error" } as const;
export const requireSyntheticUpdate = (stack: unknown, native: unknown, rollback: unknown) => {
  const parsed = Schema.decodeUnknownOption(plan)(native, strict);
  const source = Schema.decodeUnknownOption(stackShape)(stack, strict);
  if (Option.isNone(parsed) || Option.isNone(source)) {
    throw new Error(
      "Expected one settled Tesco production Worker update with unchanged configuration and bindings.",
    );
  }
  const node = parsed.value.resources.TescoMcp;
  const { attr, props } = node.state;
  const { output } = source.value;
  if (
    !pointsTo(output.mcpUrl, "url", node.resource) ||
    !pointsTo(output.workerName, "workerName", node.resource) ||
    output.mcpUrl !== parsed.value.output.mcpUrl ||
    output.workerName !== parsed.value.output.workerName
  ) {
    throw new Error("Expected Tesco stack outputs from the planned Worker.");
  }
  if (
    node.resource !== source.value.resources.TescoMcp ||
    !Schema.is(declaration)(node.resource) ||
    rollback !== attr.versionId
  ) {
    throw new Error("Missing Tesco Worker ownership or matching rollback version.");
  }
  const names = [
    "TESCO_EXECUTOR_TOKEN_SHA256",
    "TESCO_OPERATOR_TOKEN_SHA256",
    "TESCO_SESSION_ENCRYPTION_KEY",
  ] as const;
  if (
    attr.secretNames.length !== names.length ||
    !names.every((name) => attr.secretNames.includes(name)) ||
    names.some((name) => Redacted.value(props.env[name]) !== Redacted.value(node.props.env[name]))
  ) {
    throw new Error("Tesco Worker secret names or values changed.");
  }
};

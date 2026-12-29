import type { StackPlan } from "alchemy/Alchemist";
import { Redacted, Schema } from "effect";

import { EnabledActiveProfileLimits, EnabledOperations } from "@personal/sigen";

export interface Target {
  readonly namespaceBinding: "SigenAccountObject";
  readonly namespaceId: string;
  readonly limiter: {
    readonly name: "SIGEN_OWNER_LIMIT";
    readonly namespaceId: string;
    readonly simple: { readonly limit: 30; readonly period: 60 };
  };
  readonly origin: string;
  readonly secretNames: readonly string[];
  readonly stack: "SigenApi";
  readonly worker: "sigen-api";
}
export const exactNames = (actual: readonly string[], expected: readonly string[]) =>
  actual.length === expected.length && expected.every((key) => actual.includes(key));

const Policy = Schema.Struct({
  SIGEN_CONTROLS_ENABLED: Schema.Literals(["false", "true"]),
  SIGEN_ENABLED_ACTIVE_PROFILE_LIMITS: Schema.String,
  SIGEN_ENABLED_OPERATIONS: Schema.String,
});

const policyEntries = (value: string) =>
  value === "" ? [] : value.split(",").map((entry) => entry.trim());

export const readSigenPolicy = (encoded: string) => {
  try {
    const policy = Schema.decodeUnknownSync(Schema.fromJsonString(Policy))(encoded, {
      onExcessProperty: "error",
    });
    Schema.decodeUnknownSync(EnabledOperations)(policyEntries(policy.SIGEN_ENABLED_OPERATIONS));
    Schema.decodeUnknownSync(EnabledActiveProfileLimits)(
      policyEntries(policy.SIGEN_ENABLED_ACTIVE_PROFILE_LIMITS),
    );
    return policy;
  } catch {
    throw new Error(
      "SIGEN_DEPLOY_POLICY_JSON must explicitly contain all three valid existing policy strings.",
    );
  }
};

const PriorWorker = Schema.Struct({
  accountId: Schema.String,
  crons: Schema.Tuple([]),
  durableObjectNamespaces: Schema.Record(Schema.String, Schema.String),
  routes: Schema.Tuple([]),
  secretNames: Schema.Array(Schema.String),
  url: Schema.String,
  versionId: Schema.String,
  workerName: Schema.String,
});

const SecretEnv = Schema.Record(Schema.String, Schema.Redacted(Schema.String));

const WorkerUpdate = Schema.Struct({
  compatibility: Schema.Struct({
    date: Schema.Literal("2026-10-19"),
    flags: Schema.Tuple([Schema.Literal("nodejs_compat")]),
  }),
  env: SecretEnv,
  exports: Schema.Struct({
    default: Schema.Unknown,
    SigenAccountObject: Schema.Struct({
      constructor: Schema.Unknown,
      kind: Schema.Literal("durableObject"),
      services: Schema.Unknown,
    }),
  }),
  main: Schema.Literal("apps/sigen-api/src/worker.ts"),
  name: Schema.Literal("sigen-api"),
  observability: Schema.Struct({ enabled: Schema.Literal(false) }),
  workersDev: Schema.Literal(true),
});

const NativeLimiter = Schema.Struct({
  bindings: Schema.Tuple([
    Schema.Struct({
      type: Schema.Literal("ratelimit"),
      name: Schema.Literal("SIGEN_OWNER_LIMIT"),
      namespaceId: Schema.String,
      simple: Schema.Struct({ limit: Schema.Literal(30), period: Schema.Literal(60) }),
    }),
  ]),
});
const NativeObject = Schema.Struct({
  bindings: Schema.Tuple([
    Schema.Struct({
      type: Schema.Literal("durable_object_namespace"),
      name: Schema.Literal("SigenAccountObject"),
      className: Schema.Literal("SigenAccountObject"),
      scriptName: Schema.optional(Schema.Undefined),
      hostNamespace: Schema.optional(Schema.Undefined),
      transferredFrom: Schema.optional(Schema.Undefined),
    }),
  ]),
});
const ExistingOwner = Schema.Struct({
  bindings: Schema.Array(
    Schema.Struct({ action: Schema.Literal("noop"), sid: Schema.String, data: Schema.Unknown }),
  ),
  action: Schema.Literals(["noop", "update"]),
  adopting: Schema.optional(Schema.Boolean),
  props: Schema.optional(Schema.Unknown),
  renamedFrom: Schema.optional(Schema.Array(Schema.String)),
  state: Schema.Struct({
    attr: PriorWorker,
    props: Schema.Struct({ env: SecretEnv }),
    status: Schema.Literals(["created", "updated"]),
  }),
});

type ReleasePlan = Pick<StackPlan, "actions" | "resources" | "stack"> & {
  readonly native: {
    readonly actionDeletions: Readonly<Record<string, unknown>>;
    readonly actions: Readonly<Record<string, unknown>>;
    readonly deletions: Readonly<Record<string, unknown>>;
    readonly destroy?: boolean;
    readonly resources: Readonly<Record<string, unknown>>;
  };
};

const requireWorkerRow = (plan: ReleasePlan, target: Target) => {
  const [row] = plan.resources;
  if (
    plan.stack.name !== target.stack ||
    plan.stack.stage !== "prod" ||
    plan.native.destroy === true ||
    plan.actions.length !== 0 ||
    Object.keys(plan.native.actions).length !== 0 ||
    Object.values(plan.native.actionDeletions).some((node) => node !== undefined) ||
    Object.values(plan.native.deletions).some((node) => node !== undefined) ||
    Object.keys(plan.native.resources).length !== 1 ||
    plan.resources.length !== 1 ||
    !row ||
    row.fqn !== target.stack ||
    row.logicalId !== target.stack ||
    row.resourceType !== "Cloudflare.Worker" ||
    row.providerMode === "local" ||
    (row.action !== "update" && row.action !== "noop") ||
    row.bindings.some((binding) => binding.action !== "noop") ||
    !exactNames(
      row.bindings.map(({ sid }) => sid),
      [target.limiter.name, target.namespaceBinding],
    )
  ) {
    throw new Error(
      "Expected one existing production Worker with only a code update or no-op and no binding changes.",
    );
  }
  return row;
};

export const requireNativeBindings = (
  bindings: readonly { readonly sid: string; readonly data: unknown }[],
  namespaceId: string,
) => {
  const native = new Map(bindings.map(({ sid, data }) => [sid, data]));
  if (bindings.length !== 2 || native.size !== 2) {
    throw new Error("Expected exactly two native Sigen bindings.");
  }
  const options = { onExcessProperty: "error" } as const;
  Schema.decodeUnknownSync(NativeObject)(native.get("SigenAccountObject"), options);
  const limiter = Schema.decodeUnknownSync(NativeLimiter)(native.get("SIGEN_OWNER_LIMIT"), options);
  if (limiter.bindings[0].namespaceId !== namespaceId) {
    throw new Error("Native rate-limit namespace mismatch.");
  }
};

export const requireSafePlan = (
  plan: ReleasePlan,
  target: Target,
  accountId: string,
  liveVersion: string,
) => {
  const row = requireWorkerRow(plan, target);
  const resource = Schema.decodeUnknownSync(ExistingOwner)(plan.native.resources[row.fqn]);
  if (
    resource.action !== row.action ||
    (resource.renamedFrom?.length ?? 0) > 0 ||
    resource.adopting === true
  ) {
    throw new Error("Production Worker ownership is missing, unsettled, or subject to migration.");
  }
  requireNativeBindings(resource.bindings, target.limiter.namespaceId);
  const { attr } = resource.state;
  if (
    attr.accountId !== accountId ||
    attr.workerName !== target.worker ||
    attr.url !== target.origin ||
    attr.versionId !== liveVersion ||
    !exactNames(Object.keys(attr.durableObjectNamespaces), [target.namespaceBinding]) ||
    attr.durableObjectNamespaces[target.namespaceBinding] !== target.namespaceId ||
    !exactNames(attr.secretNames, target.secretNames) ||
    !exactNames(Object.keys(resource.state.props.env), target.secretNames)
  ) {
    throw new Error(
      "Persisted production Worker, namespace, or secret names do not match the approved release target.",
    );
  }
  if (resource.action === "update") {
    const desired = Schema.decodeUnknownSync(WorkerUpdate)(resource.props, {
      onExcessProperty: "error",
    });
    const prior = resource.state.props.env;
    if (
      !exactNames(Object.keys(desired.env), target.secretNames) ||
      target.secretNames.some((name) => {
        const before = prior[name];
        const after = desired.env[name];
        return !before || !after || Redacted.value(before) !== Redacted.value(after);
      })
    ) {
      throw new Error("Worker credentials or control policy would change.");
    }
  }
  return row.action;
};

export const LiveSettings = Schema.Struct({
  result: Schema.Struct({
    bindings: Schema.Array(
      Schema.Struct({
        class_name: Schema.optional(Schema.String),
        name: Schema.String,
        namespace_id: Schema.optional(Schema.String),
        script_name: Schema.optional(Schema.String),
        simple: Schema.optional(
          Schema.Struct({
            limit: Schema.Number,
            period: Schema.Number,
          }),
        ),
        text: Schema.optional(Schema.String),
        type: Schema.String,
      }),
    ),
    compatibility_date: Schema.Literal("2026-10-19"),
    compatibility_flags: Schema.Array(Schema.String),
    logpush: Schema.optional(Schema.Literal(false)),
    observability: Schema.optional(Schema.Struct({ enabled: Schema.Literal(false) })),
    tags: Schema.Array(Schema.String),
    tail_consumers: Schema.optional(Schema.Tuple([])),
  }),
  success: Schema.Literal(true),
});

export const requireLiveBindings = (
  { result }: typeof LiveSettings.Type,
  target: Target,
  accountId: string,
) => {
  const plain = {
    ALCHEMY_CLOUDFLARE_ACCOUNT_ID: accountId,
    ALCHEMY_PHASE: "runtime",
    ALCHEMY_STACK_NAME: target.stack,
    ALCHEMY_STAGE: "prod",
    ALCHEMY_WORKER_NAME: target.worker,
  };
  const byName = new Map(result.bindings.map((item) => [item.name, item]));
  const object = byName.get(target.namespaceBinding);
  const limit = byName.get(target.limiter.name);
  if (
    !exactNames(result.tags, [
      `alchemy:stack:${target.stack}`,
      "alchemy:stage:prod",
      `alchemy:id:${target.stack}`,
      `alchemy:dos:${target.namespaceBinding}`,
    ]) ||
    !exactNames(result.compatibility_flags, ["nodejs_compat", "new_module_registry"]) ||
    result.bindings.length !== Object.keys(plain).length + target.secretNames.length + 2 ||
    Object.entries(plain).some(([name, text]) => {
      const binding = byName.get(name);
      return binding?.type !== "plain_text" || binding.text !== text;
    }) ||
    target.secretNames.some((name) => byName.get(name)?.type !== "secret_text") ||
    limit?.type !== "ratelimit" ||
    limit.namespace_id !== target.limiter.namespaceId ||
    limit.simple?.limit !== target.limiter.simple.limit ||
    limit.simple.period !== target.limiter.simple.period ||
    object?.type !== "durable_object_namespace" ||
    (object.script_name !== undefined && object.script_name !== target.worker) ||
    object.class_name !== target.namespaceBinding ||
    object.namespace_id !== target.namespaceId
  ) {
    throw new Error("Live Worker ownership, runtime settings or bindings have changed.");
  }
};

const Subdomain = Schema.Struct({
  result: Schema.Struct({ subdomain: Schema.String }),
  success: Schema.Literal(true),
});
const WorkerRoute = Schema.Struct({
  result: Schema.Struct({
    enabled: Schema.Literal(true),
    previews_enabled: Schema.Literal(true),
  }),
  success: Schema.Literal(true),
});
const VersionId = Schema.String.check(Schema.isUUID());
const Deployments = Schema.Struct({
  result: Schema.Struct({
    deployments: Schema.NonEmptyArray(
      Schema.Struct({
        versions: Schema.Array(Schema.Struct({ percentage: Schema.Number, version_id: VersionId })),
      }),
    ),
  }),
  success: Schema.Literal(true),
});

export const inspectWorker = async (
  request: (path: string) => Response | Promise<Response>,
  target: Target,
  accountId: string,
) => {
  const read = async (path: string) => {
    const response = await request(path);
    if (!response.ok) {
      throw new Error("Worker metadata unavailable.");
    }
    const body: unknown = await response.json();
    return body;
  };
  const script = `scripts/${target.worker}`;
  const domain = Schema.decodeUnknownSync(Subdomain)(await read("subdomain"));
  if (`https://${target.worker}.${domain.result.subdomain}.workers.dev` !== target.origin) {
    throw new Error("Cloudflare account does not serve the existing Executor host.");
  }
  Schema.decodeUnknownSync(WorkerRoute)(await read(`${script}/subdomain`));
  const settings = Schema.decodeUnknownSync(LiveSettings)(await read(`${script}/settings`));
  requireLiveBindings(settings, target, accountId);
  const history = Schema.decodeUnknownSync(Deployments)(await read(`${script}/deployments`));
  const [{ versions }] = history.result.deployments;
  if (versions.length !== 1 || versions[0]?.percentage !== 100) {
    throw new Error("Expected one active Worker version serving all traffic.");
  }
  return versions[0].version_id;
};

const Published = Schema.Struct({
  apiUrl: Schema.String,
  versionId: VersionId,
  workerName: Schema.String,
});

export const requirePublished = (
  output: unknown,
  target: Target,
  baseline: string,
  active: string,
) => {
  const worker = Schema.decodeUnknownSync(Published)(output);
  if (
    active === baseline ||
    worker.workerName !== target.worker ||
    worker.apiUrl !== target.origin ||
    worker.versionId !== active
  ) {
    throw new Error("Active Worker does not match the Alchemy result.");
  }
};

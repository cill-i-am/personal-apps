import { Redacted } from "effect";
import { describe, expect, it } from "vitest";

import {
  inspectWorker,
  readSigenPolicy,
  requirePublished,
  requireSafePlan,
} from "./private-release.js";

const spec = {
  namespaceBinding: "SigenAccountObject",
  namespaceId: "b".repeat(32),
  limiter: { name: "SIGEN_OWNER_LIMIT", namespaceId: "12345", simple: { limit: 30, period: 60 } },
  origin: "https://sigen-api.synthetic.workers.dev",
  secretNames: [
    "SIGEN_OWNER_TOKEN_SHA256",
    "SIGEN_OPERATOR_TOKEN_SHA256",
    "SIGEN_SESSION_ENCRYPTION_KEY",
    "SIGEN_CONTROLS_ENABLED",
    "SIGEN_ENABLED_OPERATIONS",
    "SIGEN_ENABLED_ACTIVE_PROFILE_LIMITS",
  ],
  stack: "SigenApi",
  worker: "sigen-api",
} as const;
const account = "a".repeat(32);

const version = "11111111-1111-4111-8111-111111111111";
const secretNames = [
  "SIGEN_OWNER_TOKEN_SHA256",
  "SIGEN_OPERATOR_TOKEN_SHA256",
  "SIGEN_SESSION_ENCRYPTION_KEY",
  "SIGEN_CONTROLS_ENABLED",
  "SIGEN_ENABLED_OPERATIONS",
  "SIGEN_ENABLED_ACTIVE_PROFILE_LIMITS",
];
const env = Object.fromEntries(secretNames.map((name) => [name, Redacted.make(name)]));
const props = {
  compatibility: { date: "2026-10-19", flags: ["nodejs_compat"] },
  env,
  exports: {
    SigenAccountObject: {
      constructor: {},
      kind: "durableObject",
      services: {},
    },
    default: {},
  },
  main: "apps/sigen-api/src/worker.ts",
  name: spec.worker,
  observability: { enabled: false },
  workersDev: true,
};

const row = {
  action: "update",
  bindings: [
    { action: "noop", sid: "SigenAccountObject" },
    { action: "noop", sid: spec.limiter.name },
  ],
  fqn: "SigenApi",
  logicalId: "SigenApi",
  resourceType: "Cloudflare.Worker",
} as const;

const objectBinding = {
  type: "durable_object_namespace",
  name: spec.namespaceBinding,
  className: spec.namespaceBinding,
};
const limitBinding = { type: "ratelimit", ...spec.limiter };
const objectNode = {
  action: "noop",
  sid: spec.namespaceBinding,
  data: { bindings: [objectBinding] },
};
const limitNode = { action: "noop", sid: spec.limiter.name, data: { bindings: [limitBinding] } };
const owner = {
  bindings: [objectNode, limitNode],
  action: "update",
  props,
  state: {
    props: { env },
    attr: {
      crons: [],
      routes: [],
      url: spec.origin,
      versionId: version,
      accountId: account,
      durableObjectNamespaces: { SigenAccountObject: spec.namespaceId },
      secretNames,
      workerName: spec.worker,
    },
    status: "updated",
  },
} as const;

const plan = {
  actions: [],
  native: {
    actionDeletions: {},
    actions: {},
    deletions: {},
    resources: { SigenApi: owner },
  },
  resources: [row],
  stack: { name: "SigenApi", stage: "prod" },
} as const;

const expectRejectedOwner = (changed: unknown) => {
  expect(() =>
    requireSafePlan(
      {
        ...plan,
        native: { ...plan.native, resources: { SigenApi: changed } },
      },
      spec,
      account,
      version,
    ),
  ).toThrow();
};

describe("private integration release guard", () => {
  it("permits a code-only update of the existing Worker", () => {
    expect(requireSafePlan(plan, spec, account, version)).toBe("update");
  });

  it("permits a no-op without treating it as a release mutation", () => {
    expect(
      requireSafePlan(
        {
          ...plan,
          native: {
            ...plan.native,
            resources: { SigenApi: { ...owner, action: "noop" } },
          },
          resources: [{ ...row, action: "noop" }],
        },
        spec,
        account,
        version,
      ),
    ).toBe("noop");
  });

  it.each(["create", "adopted", "replace", "delete", "orphaned"] as const)(
    "refuses %s even if its advertised Worker is present",
    (action) => {
      expect(() =>
        requireSafePlan(
          {
            ...plan,
            resources: [{ ...row, action }],
          },
          spec,
          account,
          version,
        ),
      ).toThrow("Expected one existing production Worker");
    },
  );

  it("rejects a projected update with a native no-op", () => {
    expect(() =>
      requireSafePlan(
        {
          ...plan,
          native: {
            ...plan.native,
            resources: { SigenApi: { ...owner, action: "noop" } },
          },
        },
        spec,
        account,
        version,
      ),
    ).toThrow("Production Worker ownership");
  });

  describe.each(row.bindings)("binding $sid", ({ sid }) => {
    it.each(["create", "delete", "update"] as const)(
      "refuses %s even on a Worker update",
      (action) => {
        const bindings = row.bindings.map((binding) =>
          binding.sid === sid ? { ...binding, action } : binding,
        );
        expect(() =>
          requireSafePlan({ ...plan, resources: [{ ...row, bindings }] }, spec, account, version),
        ).toThrow("Expected one existing production Worker");
      },
    );
  });

  it("refuses a foreign binding even with no changes", () => {
    const bindings = [row.bindings[0], { ...row.bindings[1], sid: "foreign" }];
    expect(() =>
      requireSafePlan({ ...plan, resources: [{ ...row, bindings }] }, spec, account, version),
    ).toThrow("Expected one existing production Worker");
  });

  it.each([
    { actions: { extra: {} } },
    { actionDeletions: { extra: {} } },
    { deletions: { extra: {} } },
    { resources: { SigenApi: owner, extra: owner } },
  ])("rejects any extra native action, removal or resource", (other) => {
    expect(() =>
      requireSafePlan({ ...plan, native: { ...plan.native, ...other } }, spec, account, version),
    ).toThrow();
  });

  it("refuses a different account, integration, or stage", () => {
    expect(() => requireSafePlan(plan, spec, "b".repeat(32), version)).toThrow();
    expect(() =>
      requireSafePlan(
        { ...plan, stack: { name: "ForeignStack", stage: "prod" } },
        spec,
        account,
        version,
      ),
    ).toThrow();
    expect(() =>
      requireSafePlan(
        {
          ...plan,
          stack: { name: "SigenApi", stage: "pr-1" },
        },
        spec,
        account,
        version,
      ),
    ).toThrow();
  });

  it.each([
    { ...owner, renamedFrom: ["old"] },
    { ...owner, adopting: true },
    { ...owner, state: { ...owner.state, status: "updating" } },
    {
      ...owner,
      state: {
        ...owner.state,
        attr: { ...owner.state.attr, versionId: undefined },
      },
    },
    {
      ...owner,
      state: { ...owner.state, attr: { ...owner.state.attr, secretNames: [] } },
    },
    {
      ...owner,
      state: {
        ...owner.state,
        attr: {
          ...owner.state.attr,
          durableObjectNamespaces: { SigenAccountObject: "wrong" },
        },
      },
    },
  ])("refuses changed, foreign, or unsettled ownership", (changed) => {
    expectRejectedOwner(changed);
  });

  it.each([
    { env: {} },
    { env: { ...env, SIGEN_SESSION_ENCRYPTION_KEY: Redacted.make("changed") } },
    { env: { ...env, SIGEN_ENABLED_OPERATIONS: Redacted.make("changed") } },
    { env: { ...env, SIGEN_ENABLED_ACTIVE_PROFILE_LIMITS: "" } },
    { workersDev: false },
    { domain: "other.example" },
    { exports: { ...props.exports, SecondObject: {} } },
    { routes: ["example.com/*"] },
  ])("rejects changes hidden behind unchanged binding rows", (change) => {
    const changed = { ...owner, props: { ...props, ...change } };
    expectRejectedOwner(changed);
  });

  it("stops if a different version is live than in state", () => {
    expect(() => requireSafePlan(plan, spec, account, "other")).toThrow();
  });

  it.each([
    { SIGEN_ENABLED_OPERATIONS: "set_new_setting" },
    { SIGEN_ENABLED_OPERATIONS: "set_solar_power_limit,set_solar_power_limit" },
    { SIGEN_ENABLED_ACTIVE_PROFILE_LIMITS: "*" },
    { SIGEN_CONTROLS_ENABLED: "yes" },
  ])("rejects malformed control policies before planning", (invalid) => {
    expect(() =>
      readSigenPolicy(
        JSON.stringify({
          SIGEN_CONTROLS_ENABLED: "false",
          SIGEN_ENABLED_ACTIVE_PROFILE_LIMITS: "",
          SIGEN_ENABLED_OPERATIONS: "",
          ...invalid,
        }),
      ),
    ).toThrow();
  });

  it("distinguishes intentional empty Sigen allowlists from an unset key", () => {
    const policy = {
      SIGEN_CONTROLS_ENABLED: "false",
      SIGEN_ENABLED_ACTIVE_PROFILE_LIMITS: "",
      SIGEN_ENABLED_OPERATIONS: "",
    };
    expect(readSigenPolicy(JSON.stringify(policy))).toEqual(policy);
    expect(() => readSigenPolicy(JSON.stringify({ SIGEN_CONTROLS_ENABLED: "false" }))).toThrow();
    expect(() => readSigenPolicy(JSON.stringify({ ...policy, unexpected: "value" }))).toThrow();
  });
});

const metadata = () => {
  const limiter = {
    name: "SIGEN_OWNER_LIMIT",
    namespace_id: spec.limiter.namespaceId as string,
    simple: { limit: 30, period: 60 },
    type: "ratelimit",
  };
  const object = {
    class_name: "SigenAccountObject",
    name: "SigenAccountObject",
    namespace_id: spec.namespaceId,
    type: "durable_object_namespace",
  };
  const bindings: { name: string; type: string; text?: string }[] = [
    ...secretNames.map((name) => ({ name, type: "secret_text" })),
    ...Object.entries({
      ALCHEMY_CLOUDFLARE_ACCOUNT_ID: account,
      ALCHEMY_PHASE: "runtime",
      ALCHEMY_STACK_NAME: "SigenApi",
      ALCHEMY_STAGE: "prod",
      ALCHEMY_WORKER_NAME: "sigen-api",
    }).map(([name, text]) => ({ name, text, type: "plain_text" })),
    object,
    limiter,
  ];
  const settings = {
    bindings,
    compatibility_date: "2026-10-19",
    compatibility_flags: ["nodejs_compat", "new_module_registry"],
    tags: [
      "alchemy:stack:SigenApi",
      "alchemy:stage:prod",
      "alchemy:id:SigenApi",
      "alchemy:dos:SigenAccountObject",
    ],
  };
  const route = { enabled: true, previews_enabled: true };
  const domain = { subdomain: "synthetic" };
  const versions = [{ percentage: 100, version_id: version }];
  const responses = new Map<string, unknown>([
    ["subdomain", domain],
    ["scripts/sigen-api/subdomain", route],
    ["scripts/sigen-api/settings", settings],
    ["scripts/sigen-api/deployments", { deployments: [{ versions }] }],
  ]);
  return {
    bindings,
    domain,
    limiter,
    object,
    route,
    settings,
    versions,
    inspect: async () =>
      await inspectWorker(
        (path) => Response.json({ result: responses.get(path), success: true }),
        spec,
        account,
      ),
  };
};

describe("live Worker checks", () => {
  it("requires the existing route, ownership, six secrets, runtime, limiter and namespace", async () => {
    expect(await metadata().inspect()).toBe(version);
  });

  it.each([
    { namespace_id: "foreign" },
    { name: "other" },
    { class_name: "other" },
    { script_name: "foreign" },
    { type: "plain_text" },
  ])("rejects live namespace or binding drift", async (changed) => {
    const live = metadata();
    Object.assign(live.object, changed);
    await expect(live.inspect()).rejects.toThrow();
  });

  const corruptions: Record<string, (live: ReturnType<typeof metadata>) => void> = {
    host: ({ domain }) => {
      domain.subdomain = "other";
    },
    route: ({ route }) => {
      route.enabled = false;
    },
    traffic: ({ versions }) => {
      versions.push({ percentage: 0, version_id: version });
    },
    tags: ({ settings }) => {
      settings.tags.pop();
    },
    compatibility: ({ settings }) => {
      settings.compatibility_flags.pop();
    },
    extraBinding: ({ bindings }) => {
      bindings.push({ name: "more", type: "plain_text", text: "value" });
    },
    missingSecret: ({ bindings }) => {
      bindings.shift();
    },
    foreignSecret: ({ bindings }) => {
      bindings[0] = { name: "foreign", type: "secret_text" };
    },
    plaintextSecret: ({ bindings }) => {
      bindings[0] = {
        name: "SIGEN_OWNER_TOKEN_SHA256",
        type: "plain_text",
        text: "value",
      };
    },
    limiterNamespace: ({ limiter }) => {
      limiter.namespace_id = "1";
    },
    limiterBudget: ({ limiter }) => {
      limiter.simple.limit += 1;
    },
    limiterPeriod: ({ limiter }) => {
      limiter.simple.period += 1;
    },
  };
  it.each(Object.entries(corruptions))("rejects unexpected %s", async (_, corrupt) => {
    const live = metadata();
    corrupt(live);
    await expect(live.inspect()).rejects.toThrow();
  });

  it("confirms the deployed host, Worker and version against the active deployment", () => {
    const published = {
      apiUrl: spec.origin,
      versionId: version,
      workerName: spec.worker,
    };
    const previous = "22222222-2222-4222-8222-222222222222";
    expect(() => {
      requirePublished(published, spec, previous, version);
    }).not.toThrow();
    expect(() => {
      requirePublished(published, spec, previous, "other");
    }).toThrow();
    expect(() => {
      requirePublished(published, spec, version, version);
    }).toThrow();
    expect(() => {
      requirePublished({ ...published, apiUrl: "https://other.invalid" }, spec, previous, version);
    }).toThrow();
  });
});

describe("native Worker binding preflight", () => {
  it.each(
    [
      [],
      [objectNode, objectNode],
      [objectNode, { ...limitNode, action: "update" }],
      [
        objectNode,
        { ...limitNode, data: { bindings: [{ ...limitBinding, namespaceId: "99999" }] } },
      ],
      [
        objectNode,
        {
          ...limitNode,
          data: { bindings: [{ ...limitBinding, simple: { limit: 31, period: 60 } }] },
        },
      ],
      [objectNode, { ...limitNode, data: { bindings: [limitBinding, objectBinding] } }],
      [
        limitNode,
        { ...objectNode, data: { bindings: [{ ...objectBinding, className: "Foreign" }] } },
      ],
      [
        limitNode,
        { ...objectNode, data: { bindings: [{ ...objectBinding, scriptName: "foreign" }] } },
      ],
      [
        limitNode,
        { ...objectNode, data: { bindings: [{ ...objectBinding, transferredFrom: ["foreign"] }] } },
      ],
      [
        limitNode,
        { ...objectNode, data: { bindings: [{ ...objectBinding, renamedFrom: ["former"] }] } },
      ],
    ].map((bindings) => ({ bindings })),
  )("rejects a native binding mismatch even with projected no-ops", ({ bindings }) => {
    expectRejectedOwner({ ...owner, bindings });
  });
});

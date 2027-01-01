import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Schema } from "effect";
import { waitForReadback } from "@personal-apps/release-readback";
import type { Clock } from "@personal-apps/release-readback";
import { actorRegistry } from "../src/actors.ts";

const modes = new Set(["off", "synthetic", "operational"]);
const text = Schema.String;
const id = /^[a-f0-9]{32}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const revision = /^[a-f0-9]{40}$/u;
const versionKey = (value: string) => value.replaceAll("-", "");
const hash = /^[a-f0-9]{64}$/u;
const Config = Schema.Struct({
  workerName: text,
  authDatabaseId: text,
  authDatabaseName: text,
  boardNamespaceId: text,
  attachmentBucket: text,
  origin: text,
  schemaSha256: text,
  migrationName: text,
  migrationSha256: text,
  initialVersion: text,
  initialRevision: text,
});
const Binding = Schema.Struct({
  name: text,
  type: text,
  text: Schema.optional(text),
  id: Schema.optional(text),
  database_id: Schema.optional(text),
  class_name: Schema.optional(text),
  namespace_id: Schema.optional(text),
  script_name: Schema.optional(text),
  bucket_name: Schema.optional(text),
});
const Settings = Schema.Struct({
  bindings: Schema.Array(Binding),
  compatibility_date: text,
  compatibility_flags: Schema.Array(text),
  usage_model: text,
  tags: Schema.Array(text),
  placement: Schema.Record(text, Schema.Unknown),
  tail_consumers: Schema.Array(Schema.Unknown),
  logpush: Schema.Boolean,
  observability: Schema.optional(Schema.Struct({ enabled: Schema.Boolean })),
});
const Deployments = Schema.Struct({
  deployments: Schema.Array(
    Schema.Struct({
      versions: Schema.Array(Schema.Struct({ version_id: text, percentage: Schema.Number })),
    }),
  ),
});
const Version = Schema.Struct({
  id: text,
  resources: Schema.Struct({
    bindings: Schema.Array(Binding),
    script_runtime: Schema.Struct({
      compatibility_date: text,
      compatibility_flags: Schema.Array(text),
      usage_model: text,
    }),
  }),
});
const SchemaRow = Schema.Struct({ type: text, name: text, sql: text });
const MigrationRow = Schema.Struct({ name: text, hash: text });
const envelope = Schema.Struct({ success: Schema.Boolean, result: Schema.Unknown });
const authSchemaSql =
  "SELECT type,name,sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' ORDER BY type,name";
const journalSql = "SELECT name,hash FROM __alchemy_migrations ORDER BY id";
const boardExports = { Board: { type: "durable-object", storage: "sqlite" } };
const authSecrets = ["BETTER_AUTH_SECRET", "OWNER_ENROLLMENT_SECRET"];
const alchemyBindings = [
  "ALCHEMY_CLOUDFLARE_ACCOUNT_ID",
  "ALCHEMY_PHASE",
  "ALCHEMY_STACK_NAME",
  "ALCHEMY_STAGE",
  "ALCHEMY_WORKER_NAME",
];
const plainNames = [...alchemyBindings, "AUTH_ORIGIN", "CALLBACKS", "REVISION"];
const requiredNames = [...plainNames, ...authSecrets, "AUTH_DB", "BOARD", "FILES"].toSorted();
const digest = (source: Uint8Array | string) => createHash("sha256").update(source).digest("hex");
const checked = <S extends Schema.Constraint>(schema: S, value: unknown, detail: string) => {
  assert.ok(Schema.is(schema)(value), detail);
  return value;
};
const parse = (value: string | undefined) => {
  try {
    const result: unknown = JSON.parse(value ?? "null");
    return result;
  } catch {
    throw new Error("Invalid private release configuration");
  }
};
export const schemaFingerprint = (rows: readonly (typeof SchemaRow.Type)[]) =>
  digest(JSON.stringify(rows.map(({ type, name, sql }) => ({ type, name, sql }))));
export const verifyBundle = (source: Uint8Array, expected: string | undefined) => {
  assert.ok(
    expected !== undefined && hash.test(expected) && digest(source) === expected,
    "Board artifact digest mismatch",
  );
};
const assertContext = (stage: string, env: NodeJS.ProcessEnv) => {
  const sha = env.GITHUB_SHA;
  assert.ok(
    stage === "preview" &&
      env.GITHUB_REPOSITORY === "cill-i-am/personal-apps" &&
      env.GITHUB_REF === "refs/heads/main" &&
      env.GITHUB_EVENT_NAME === "push" &&
      env.AGENT_BOARD_PREVIEW_ENABLED === "true" &&
      sha !== undefined &&
      revision.test(sha) &&
      sha === env.TESTED_SHA &&
      sha === env.MAIN_SHA,
    "Invalid Board preview context",
  );
  return sha;
};
const privateConfig = (env: NodeJS.ProcessEnv) => {
  const config = checked(
    Config,
    parse(env.BOARD_PREVIEW_CONFIG),
    "Invalid Board preview configuration",
  );
  assert.ok(
    /^[a-z0-9-]+$/u.test(config.workerName) &&
      uuid.test(config.authDatabaseId) &&
      id.test(config.boardNamespaceId) &&
      uuid.test(config.initialVersion) &&
      revision.test(config.initialRevision) &&
      hash.test(config.schemaSha256) &&
      hash.test(config.migrationSha256) &&
      /^[a-z0-9-]+$/u.test(config.authDatabaseName) &&
      /^[a-z0-9-]+$/u.test(config.attachmentBucket) &&
      /^[a-zA-Z0-9._-]+\.sql$/u.test(config.migrationName) &&
      config.origin.startsWith(`https://${config.workerName}.`) &&
      /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/u.test(config.origin),
    "Invalid Board resource configuration",
  );
  let registry: readonly string[];
  try {
    registry = actorRegistry(env.BOARD_ACTORS);
  } catch {
    throw new Error("Invalid private Board actor registry");
  }
  return { config, registry };
};
const verifyRegistry = (rows: readonly (typeof SchemaRow.Type)[], registry: readonly string[]) => {
  const table = rows.find((row) => row.type === "table" && row.name === "board_client_grant");
  const constraint = /CHECK\s*\(\s*actor\s+IN\s*\((?<roles>[^)]+)\)\s*\)/iu.exec(table?.sql ?? "")
    ?.groups?.roles;
  const roles = constraint
    ?.split(",")
    .map((token) => /^'(?<role>[a-zA-Z0-9._-]{1,64})'$/u.exec(token.trim())?.groups?.role);
  assert.ok(
    roles !== undefined && JSON.stringify(roles) === JSON.stringify(registry),
    "Board registry does not match historical schema",
  );
};
const binding = (bindings: readonly (typeof Binding.Type)[], name: string) => {
  const found = bindings.find((item) => item.name === name);
  assert.ok(found !== undefined, "Missing Board binding");
  return found;
};
const tuple = (item: typeof Binding.Type) => [
  item.name,
  item.type,
  item.type === "plain_text" ? item.text : null,
  item.database_id ?? item.id ?? null,
  item.namespace_id ?? null,
  item.class_name ?? null,
  item.script_name ?? null,
  item.bucket_name ?? null,
];
const bindingFingerprint = (
  bindings: readonly (typeof Binding.Type)[],
  exclude: readonly string[] = [],
) =>
  JSON.stringify(
    bindings
      .filter((item) => !exclude.includes(item.name))
      .map(tuple)
      .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
const readMode = (bindings: readonly (typeof Binding.Type)[]) => {
  const mode = bindings.find((item) => item.name === "OUTCOME_MODE");
  assert.ok(
    !mode || (mode.type === "plain_text" && mode.text !== undefined && modes.has(mode.text)),
    "Invalid outcome mode binding",
  );
  return mode;
};
const verifyRuntime = (settings: typeof Settings.Type, config: typeof Config.Type) => {
  const { bindings } = settings;
  const known = new Set([
    "bindings",
    "compatibility_date",
    "compatibility_flags",
    "usage_model",
    "tags",
    "placement",
    "tail_consumers",
    "logpush",
    "observability",
    "annotations",
  ]);
  assert.ok(
    Object.keys(settings).every((key) => known.has(key)) &&
      (settings.observability === undefined ||
        Object.keys(settings.observability).every((key) => key === "enabled")),
    "Unexpected Board settings field",
  );
  const mode = readMode(bindings);
  const project = bindings.find((item) => item.name === "POSTHOG_PROJECT_KEY");
  const hasRegistry = bindings.some((item) => item.name === "BOARD_ACTORS");
  assert.ok(
    JSON.stringify(bindings.map((item) => item.name).toSorted()) ===
      JSON.stringify(
        [
          ...requiredNames,
          ...(hasRegistry ? ["BOARD_ACTORS"] : []),
          ...(mode ? ["OUTCOME_MODE"] : []),
          ...(project ? ["POSTHOG_PROJECT_KEY"] : []),
        ].toSorted(),
      ),
    "Unexpected Board binding set",
  );
  assert.ok(
    settings.compatibility_date === "2026-12-17" &&
      JSON.stringify([...settings.compatibility_flags].toSorted()) ===
        JSON.stringify(["new_module_registry", "nodejs_compat"]) &&
      settings.usage_model === "standard" &&
      Object.keys(settings.placement).length === 0 &&
      settings.tail_consumers.length === 0 &&
      !settings.logpush &&
      settings.observability?.enabled !== true,
    "Unexpected Board runtime settings",
  );
  const tags = [
    `alchemy:stack:${config.workerName}`,
    "alchemy:stage:preview",
    "alchemy:id:AgentBoard",
    "alchemy:dos:BOARD=Board",
  ].toSorted();
  assert.ok(
    JSON.stringify([...settings.tags].toSorted()) === JSON.stringify(tags),
    "Unexpected original Alchemy tags",
  );
  assert.ok(
    plainNames.every((key) => {
      const item = binding(bindings, key);
      return item.type === "plain_text" && item.text !== undefined;
    }) &&
      (!project || project.type === "secret_text") &&
      authSecrets.every((key) => binding(bindings, key).type === "secret_text") &&
      (!hasRegistry || binding(bindings, "BOARD_ACTORS").type === "secret_text"),
    "Unexpected Board text or secret binding types",
  );
  return { hasRegistry, hasProject: project !== undefined, mode: mode?.text };
};
const verifySettings = (
  settings: typeof Settings.Type,
  config: typeof Config.Type,
  registry: readonly string[],
  account: string,
) => {
  const { bindings } = settings;
  const flags = verifyRuntime(settings, config);
  const db = binding(bindings, "AUTH_DB");
  const board = binding(bindings, "BOARD");
  const files = binding(bindings, "FILES");
  assert.ok(
    db.type === "d1" &&
      (db.database_id ?? db.id) === config.authDatabaseId &&
      (db.id === undefined || db.id === config.authDatabaseId) &&
      board.type === "durable_object_namespace" &&
      board.namespace_id === config.boardNamespaceId &&
      board.class_name === "Board" &&
      board.script_name === undefined &&
      files.type === "r2_bucket" &&
      files.bucket_name === config.attachmentBucket,
    "Board resource binding drift",
  );
  assert.ok(
    binding(bindings, "AUTH_ORIGIN").text === config.origin &&
      binding(bindings, "ALCHEMY_CLOUDFLARE_ACCOUNT_ID").text === account &&
      binding(bindings, "ALCHEMY_STACK_NAME").text === config.workerName &&
      binding(bindings, "ALCHEMY_WORKER_NAME").text === config.workerName &&
      binding(bindings, "ALCHEMY_STAGE").text === "preview",
    "Board origin or ownership metadata drift",
  );
  const callbacks = checked(
    Schema.Record(text, text),
    parse(binding(bindings, "CALLBACKS").text),
    "Invalid existing callback configuration",
  );
  const valid = Object.entries(callbacks).every(([actor, value]) => {
    try {
      const url = new URL(value);
      return (
        registry.includes(actor) &&
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !url.hash &&
        !url.port
      );
    } catch {
      return false;
    }
  });
  assert.ok(valid, "Invalid existing callback configuration");
  const currentRevision = binding(bindings, "REVISION").text;
  assert.ok(
    currentRevision !== undefined && revision.test(currentRevision),
    "Unknown Board revision",
  );
  return { ...flags, currentRevision };
};
const queryRows = <S extends Schema.Constraint>(schema: S, result: unknown) => {
  const rows = checked(
    Schema.Array(Schema.Struct({ success: Schema.Boolean, results: Schema.Array(Schema.Unknown) })),
    result,
    "Invalid metadata query response",
  );
  const [first] = rows;
  assert.ok(rows.length === 1 && first?.success === true, "Board metadata query failed");
  return checked(Schema.Array(schema), first.results, "Invalid Board metadata rows");
};

const outcomeConfig = (env: NodeJS.ProcessEnv) => {
  const outcomeMode = env.OUTCOME_MODE === "" ? "off" : (env.OUTCOME_MODE ?? "off");
  assert.ok(modes.has(outcomeMode), "Invalid outcome mode");
  const projectKey = env.POSTHOG_PROJECT_KEY;
  assert.ok(
    projectKey === undefined ||
      projectKey === "" ||
      /^phc_[a-zA-Z0-9_-]{20,128}$/u.test(projectKey),
    "Invalid PostHog project key",
  );
  assert.ok(
    outcomeMode === "off" || (projectKey !== undefined && projectKey !== ""),
    "Armed outcome mode requires a project key",
  );
  const projectBindings =
    projectKey === undefined || projectKey === ""
      ? []
      : [{ name: "POSTHOG_PROJECT_KEY", type: "secret_text", text: projectKey }];
  return { outcomeMode, projectBindings };
};
export const deploy = async (
  stage: string,
  env: NodeJS.ProcessEnv,
  source: Uint8Array<ArrayBuffer>,
  trustedRevision: (prior: string, next: string) => boolean = () => false,
  clock?: Clock,
) => {
  const sha = assertContext(stage, env);
  verifyBundle(source, env.TESTED_WORKER_SHA256);
  const { outcomeMode, projectBindings } = outcomeConfig(env);
  const { config, registry } = privateConfig(env);
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  assert.ok(
    account !== undefined && id.test(account) && token !== undefined && token.length > 0,
    "Missing Board release credential",
  );
  const api = async (
    path: string,
    method: "GET" | "POST" | "PUT" = "GET",
    body?: string | FormData,
    signal?: AbortSignal,
  ) => {
    const headers = {
      Authorization: `Bearer ${token}`,
      ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}),
    };
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}${path}`,
      {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        ...(signal === undefined ? {} : { signal }),
        redirect: "error",
      },
    ).catch(() => {
      throw new Error(`Board provider ${method} transport failed`);
    });
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new Error(`Board provider ${method} invalid JSON (HTTP ${response.status})`);
    }
    const errorEnvelope = Schema.Struct({
      errors: Schema.Array(Schema.Struct({ code: Schema.Number })),
    });
    if (!response.ok || !Schema.is(envelope)(payload) || !payload.success) {
      const codes = Schema.is(errorEnvelope)(payload)
        ? payload.errors
            .map(({ code }) => code)
            .slice(0, 5)
            .join(",")
        : "";
      throw new Error(`Board provider ${method} failed (HTTP ${response.status}; codes ${codes})`);
    }
    return payload.result;
  };
  const worker = `/workers/scripts/${config.workerName}`;
  const database = `/d1/database/${config.authDatabaseId}`;
  const snapshot = async (signal?: AbortSignal) => {
    const read = async (path: string) => await api(path, "GET", undefined, signal);
    const settings = checked(Settings, await read(`${worker}/settings`), "Invalid Board settings");
    const checkedSettings = verifySettings(settings, config, registry, account);
    const active = checked(
      Deployments,
      await read(`${worker}/deployments`),
      "Invalid Board deployment metadata",
    ).deployments[0]?.versions;
    const versionId = active?.[0]?.version_id;
    assert.ok(
      active?.length === 1 &&
        active[0]?.percentage === 100 &&
        versionId !== undefined &&
        uuid.test(versionId),
      "Board is not a single active version",
    );
    const version = checked(
      Version,
      await read(`${worker}/versions/${versionId}`),
      "Invalid active Board version",
    );
    assert.ok(
      version.id === versionId &&
        version.resources.script_runtime.compatibility_date === settings.compatibility_date &&
        JSON.stringify([...version.resources.script_runtime.compatibility_flags].toSorted()) ===
          JSON.stringify([...settings.compatibility_flags].toSorted()) &&
        version.resources.script_runtime.usage_model === settings.usage_model,
      "Active Board binding drift",
    );
    const versionSettings = verifySettings(
      { ...settings, bindings: version.resources.bindings },
      config,
      registry,
      account,
    );
    const declared = checked(
      Schema.Struct({ id: text, exports: Schema.Record(text, Schema.Unknown) }),
      await read(`/workers/workers/${config.workerName}/versions/${versionId}`),
      "Invalid Board declarative exports metadata",
    );
    assert.equal(declared.id, versionId, "Board declarative exports version drift");
    const expectedExport = Schema.Struct({
      Board: Schema.Struct({
        type: Schema.Literal("durable-object"),
        storage: Schema.Literal("sqlite"),
      }),
    });
    assert.ok(
      Schema.is(expectedExport)(declared.exports) &&
        Object.keys(declared.exports).length === 1 &&
        Object.keys(declared.exports.Board).length === 2,
      "Unexpected Board Durable Object export",
    );
    const subdomain = checked(
      Schema.Struct({ enabled: Schema.Boolean, previews_enabled: Schema.Boolean }),
      await read(`${worker}/subdomain`),
      "Invalid Board subdomain",
    );
    const schedules = checked(
      Schema.Struct({ schedules: Schema.Array(Schema.Unknown) }),
      await read(`${worker}/schedules`),
      "Invalid Board schedule metadata",
    );
    assert.ok(
      subdomain.enabled && !subdomain.previews_enabled && schedules.schedules.length === 0,
      "Board route or schedule drift",
    );
    return { settings, version, versionId, ...checkedSettings, versionSettings };
  };
  const checkDatabase = async () => {
    const info = checked(
      Schema.Struct({ uuid: text, name: text }),
      await api(database),
      "Invalid Board D1 metadata",
    );
    assert.ok(
      info.uuid === config.authDatabaseId && info.name === config.authDatabaseName,
      "Board database identity drift",
    );
    const rows = queryRows(
      SchemaRow,
      await api(`${database}/query`, "POST", JSON.stringify({ sql: authSchemaSql })),
    );
    assert.ok(
      rows.length === 37 && schemaFingerprint(rows) === config.schemaSha256,
      "Board historical D1 schema drift",
    );
    verifyRegistry(rows, registry);
    const migrations = queryRows(
      MigrationRow,
      await api(`${database}/query`, "POST", JSON.stringify({ sql: journalSql })),
    );
    assert.ok(
      migrations.length === 1 &&
        migrations[0]?.name === config.migrationName &&
        migrations[0]?.hash === config.migrationSha256,
      "Board migration history drift",
    );
  };
  const coherentSnapshot = async () => {
    const state = await snapshot();
    assert.equal(
      bindingFingerprint(state.version.resources.bindings),
      bindingFingerprint(state.settings.bindings),
      "Active Board binding drift",
    );
    return state;
  };
  const before = await coherentSnapshot();
  assert.ok(
    before.hasRegistry
      ? trustedRevision(before.currentRevision, sha)
      : before.versionId === config.initialVersion &&
          before.currentRevision === config.initialRevision,
    "Untrusted previous Board publisher or revision",
  );
  await checkDatabase();
  const current = await coherentSnapshot();
  assert.ok(
    before.versionId === current.versionId &&
      before.currentRevision === current.currentRevision &&
      bindingFingerprint(before.settings.bindings) ===
        bindingFingerprint(current.settings.bindings),
    "Board changed during preflight",
  );
  const newest = checked(
    Schema.Struct({ items: Schema.Array(Schema.Struct({ id: text })) }),
    await api(`${worker}/versions?per_page=1`),
    "Invalid Board latest version metadata",
  );
  assert.ok(
    newest.items.length === 1 && newest.items[0]?.id === current.versionId,
    "Board latest version differs from the verified active version",
  );
  const form = new FormData();
  const preservedText = plainNames
    .filter((key) => key !== "REVISION")
    .map((key) => ({
      name: key,
      type: "plain_text",
      text: binding(before.settings.bindings, key).text,
    }));
  const metadata = {
    main_module: "hosted.mjs",
    exports: boardExports,
    compatibility_date: before.settings.compatibility_date,
    compatibility_flags: before.settings.compatibility_flags,
    usage_model: before.settings.usage_model,
    logpush: false,
    tail_consumers: [],
    observability: { enabled: false },
    tags: before.settings.tags,
    keep_bindings: ["secret_text"],
    bindings: [
      ...projectBindings,
      { name: "OUTCOME_MODE", type: "plain_text", text: outcomeMode },
      ...preservedText,
      ...["AUTH_DB", "BOARD", "FILES"].map((name) => ({
        name,
        type: "inherit",
        version_id: "latest",
      })),
      { name: "REVISION", type: "plain_text", text: sha },
      { name: "BOARD_ACTORS", type: "secret_text", text: JSON.stringify(registry) },
    ],
  };
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append(
    "hosted.mjs",
    new Blob([source], { type: "application/javascript+module" }),
    "hosted.mjs",
  );
  const upload = checked(
    Schema.Struct({ deployment_id: text }),
    await api(`${worker}?bindings_inherit=strict`, "PUT", form),
    "Invalid Board upload response",
  );
  const uploaded = versionKey(upload.deployment_id);
  assert.ok(
    (uuid.test(upload.deployment_id) || id.test(upload.deployment_id)) &&
      uploaded !== versionKey(before.versionId),
    "Board upload did not acknowledge a fresh version",
  );
  const expectProject = before.hasProject || projectBindings.length > 0;
  const mutable = ["BOARD_ACTORS", "REVISION", "POSTHOG_PROJECT_KEY", "OUTCOME_MODE"];
  const preserved = bindingFingerprint(before.settings.bindings, mutable);
  let settingsReady = false;
  let versionReady = false;
  const acceptedRevision = (
    state: {
      currentRevision: string;
      hasRegistry: boolean;
      hasProject: boolean;
      mode: string | undefined;
    },
    ready: boolean,
  ) => {
    assert.ok(
      ready
        ? state.currentRevision === sha &&
            state.hasRegistry &&
            state.hasProject === expectProject &&
            state.mode === outcomeMode
        : state.currentRevision === before.currentRevision &&
            state.hasRegistry === before.hasRegistry &&
            state.hasProject === before.hasProject &&
            state.mode === before.mode,
      "Unexpected Board revision or registry",
    );
  };
  await waitForReadback(async (signal) => {
    const after = await snapshot(signal);
    assert.ok(
      bindingFingerprint(after.settings.bindings, mutable) === preserved &&
        bindingFingerprint(after.version.resources.bindings, mutable) === preserved,
      "Board post-upload identity drift",
    );
    const newSettings =
      after.currentRevision === sha &&
      after.hasRegistry &&
      after.hasProject === expectProject &&
      after.mode === outcomeMode;
    const key = versionKey(after.versionId);
    const newVersion = key === uploaded;
    assert.ok(
      newVersion || key === versionKey(before.versionId),
      "Unexpected Board active version",
    );
    acceptedRevision(after, newSettings);
    acceptedRevision(after.versionSettings, newVersion);
    assert.ok(
      (!settingsReady || newSettings) && (!versionReady || newVersion),
      "Board readback regressed",
    );
    settingsReady = newSettings;
    versionReady = newVersion;
    if (newSettings && newVersion) {
      assert.equal(
        bindingFingerprint(after.settings.bindings),
        bindingFingerprint(after.version.resources.bindings),
        "Active Board binding drift",
      );
      return "ready";
    }
    return "stale";
  }, clock);
  await checkDatabase();
  try {
    const unauthorized = await fetch(`${config.origin}/mcp`, {
      method: "POST",
      redirect: "error",
    });
    assert.ok(unauthorized.status === 401);
  } catch {
    throw new Error("Anonymous Board MCP rejection failed");
  }
  console.log("Verified existing Board preview", sha);
};

export const withPreviewStage = async (run: (stage: string) => Promise<void>) => {
  const { default: alchemy } = await import("alchemy");
  const { FileSystemStateStore } = await import("alchemy/state");
  const app = await alchemy("agent-board", {
    stage: "preview",
    phase: "up",
    noTrack: true,
    stateStore: (s) => new FileSystemStateStore(s),
  });
  try {
    await run(app.stage);
  } finally {
    await app.finalize();
  }
};
const trusted = (prior: string, next: string) => {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", prior, next], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
export const main = async () => {
  const sha = assertContext("preview", process.env);
  const source = readFileSync(new URL("../dist/hosted.mjs", import.meta.url));
  verifyBundle(source, process.env.TESTED_WORKER_SHA256);
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf-8" }).trim(), sha);
  await withPreviewStage(async (stage) => {
    await deploy(stage, process.env, source, trusted);
  });
};

import { waitForReadback } from "@personal-apps/release-readback";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { migrate, name, inspect } from "./schema.mjs";

import { z } from "zod";

const modes = new Set(["off", "synthetic", "operational"]);
const text = z.string();
const envelope = z.object({ success: z.boolean(), result: z.unknown() });
const bindingSchema = z.object({
  name: text,
  id: text.optional(),
  type: text.optional(),
  text: text.optional(),
});
const versionId = text
  .regex(/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u)
  .transform((id) => id.replaceAll("-", ""));
const deployment = z.object({
  versions: z.array(z.object({ version_id: versionId, percentage: z.number() })),
});
/**
 * @param {Uint8Array} source - Exact bundle tested in verification.
 * @param {string | undefined} expected - SHA-256 from a trusted verification job.
 */
export const verifyBundle = (source, expected) => {
  assert.equal(
    createHash("sha256").update(source).digest("hex"),
    expected,
    "Worker digest mismatch",
  );
};
const assertContext = (stage, env) => {
  const context = z
    .object({
      GITHUB_REPOSITORY: z.literal("cill-i-am/personal-apps"),
      GITHUB_REF: z.literal("refs/heads/main"),
      GITHUB_EVENT_NAME: z.literal("push"),
      PARCEL_PREVIEW_ENABLED: z.literal("true"),
      GITHUB_SHA: text.regex(/^[a-f0-9]{40}$/u),
      TESTED_SHA: text,
      MAIN_SHA: text,
    })
    .safeParse(env).data;
  assert.ok(
    stage === "preview" &&
      context &&
      context.GITHUB_SHA === context.TESTED_SHA &&
      context.GITHUB_SHA === context.MAIN_SHA,
    "Invalid preview context",
  );
};
/**
 * @param {string} stage - Only the preview stage is valid.
 * @param {NodeJS.ProcessEnv} env - Caller-provided staging metadata and credentials.
 * @param {Uint8Array} source - Verified digest input.
 * @param {typeof fetch} [request] - Transport used for preview readback and upload.
 * @param {import("@personal-apps/release-readback").Clock} [clock] - Readback deadline and backoff.
 */
export const deploy = async (stage, env, source, request, clock) => {
  const {
    CLOUDFLARE_API_TOKEN: token,
    CLOUDFLARE_ACCOUNT_ID: account,
    PREVIEW_D1_ID: db,
    PREVIEW_ORIGIN: origin,
    GITHUB_SHA: sha,
  } = env;
  assertContext(stage, env);
  verifyBundle(source, env.TESTED_WORKER_SHA256);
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
  assert.ok(
    typeof token === "string" &&
      token.length > 0 &&
      /^[a-f0-9]{32}$/u.test(account) &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(db),
  );
  assert.ok(/^https:\/\/parcel-tracker-preview\.[a-z0-9-]+\.workers\.dev$/u.test(origin));
  const send = request ?? fetch;
  const api = async (path, verb, payload, signal) => {
    assert.ok(typeof path === "string" && path.startsWith("/"));
    const method = z.enum(["GET", "POST", "PUT"]).default("GET").parse(verb);
    const body = z
      .union([text, z.instanceof(FormData)])
      .optional()
      .parse(payload);
    const headers = { Authorization: `Bearer ${token}` };
    if (typeof body === "string") {
      headers["Content-Type"] = "application/json";
    }
    const response = await send(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
      method,
      headers,
      body,
      redirect: "error",
      signal: z.instanceof(AbortSignal).optional().parse(signal) ?? null,
    });
    assert.ok(response.ok, `Preview API failed: ${response.status}`);
    const json = envelope.parse(await response.json());
    assert.ok(json.success, "Preview API rejected operation");
    return json.result;
  };
  const worker = `/workers/scripts/${name}`;
  const database = `/d1/database/${db}`;
  const schedules = `${worker}/schedules`;
  const cron = "0 */3 * * *";
  const checkSchedule = async (signal) => {
    const { schedules: crons } =
      z
        .object({ schedules: z.array(z.object({ cron: text })).optional() })
        .safeParse(await api(schedules, "GET", undefined, signal)).data ?? {};
    assert.ok(
      Array.isArray(crons) && crons.length === 1 && crons[0]?.cron === cron,
      "Invalid preview schedule",
    );
  };
  const readBindings = async (signal) => {
    const {
      bindings,
      observability,
      logpush,
      tail_consumers: tails,
    } = z
      .object({
        bindings: z.array(bindingSchema),
        logpush: z.boolean(),
        tail_consumers: z.array(z.unknown()),
        observability: z
          .object({
            enabled: z.boolean(),
            logs: z.object({ enabled: z.boolean() }).optional(),
            traces: z.object({ enabled: z.boolean() }).optional(),
          })
          .nullish(),
      })
      .parse(await api(`${worker}/settings`, "GET", undefined, signal));
    assert.ok(
      !logpush &&
        tails.length === 0 &&
        observability?.enabled !== true &&
        observability?.logs?.enabled !== true &&
        observability?.traces?.enabled !== true,
      "Invalid preview observability",
    );
    return bindings;
  };
  const checkBindings = async (signal) => {
    const bindings = await readBindings(signal);
    const mode = bindings.find((item) => item.name === "OUTCOME_MODE");
    assert.ok(
      !mode || (mode.type === "plain_text" && mode.text !== undefined && modes.has(mode.text)),
      "Invalid outcome mode binding",
    );
    const project = bindings.find((item) => item.name === "POSTHOG_PROJECT_KEY");
    assert.ok(!project || project.type === "secret_text", "Invalid preview bindings");
    assert.deepEqual(bindings.map((b) => b.name).toSorted(), [
      "AUTH_SECRET",
      "DB",
      "ORIGIN",
      ...(mode ? ["OUTCOME_MODE"] : []),
      ...(project ? ["POSTHOG_PROJECT_KEY"] : []),
      "REVISION",
    ]);
    const binding = (key) => bindings.find((b) => b.name === key);
    assert.ok(
      binding("DB").id === db &&
        binding("DB").type === "d1" &&
        binding("ORIGIN").text === origin &&
        binding("ORIGIN").type === "plain_text" &&
        binding("REVISION").type === "plain_text" &&
        binding("AUTH_SECRET").type === "secret_text",
      "Invalid preview bindings",
    );
    return {
      revision: text.regex(/^[a-f0-9]{40}$/u).parse(binding("REVISION").text),
      hasProject: project !== undefined,
      mode: mode?.text,
    };
  };
  const activeVersion = async (signal) => {
    const { deployments } = z
      .object({ deployments: z.array(deployment).min(1) })
      .parse(await api(`${worker}/deployments`, "GET", undefined, signal));
    const [active] = deployments;
    assert.ok(active);
    const { versions } = active;
    const [only] = versions;
    assert.ok(versions.length === 1 && only?.percentage === 100, "Unexpected preview deployment");
    return only.version_id;
  };
  const previous = await checkBindings();
  const expectedProject = previous.hasProject || projectBindings.length > 0;
  await checkSchedule();
  const previousVersion = await activeVersion();
  const info = z.object({ uuid: text, name: text }).parse(await api(database));
  assert.ok(info.uuid === db && info.name === name);
  await migrate(info.name, async (sql) => {
    assert.equal(sql, inspect, "Pending migration requires a separate schema release");
    const result = z
      .array(z.object({ success: z.boolean(), results: z.array(z.unknown()).optional() }))
      .parse(await api(`${database}/query`, "POST", JSON.stringify({ sql })));
    assert.ok(result.length && result.every((row) => row.success), "Preview D1 query failed");
    return result[0].results;
  });
  const form = new FormData();
  const metadata = {
    main_module: "worker.js",
    compatibility_date: "2026-05-01",
    compatibility_flags: ["nodejs_compat"],
    observability: { enabled: false },
    keep_bindings: ["secret_text"],
    bindings: [
      ...projectBindings,
      { name: "OUTCOME_MODE", type: "plain_text", text: outcomeMode },
      { name: "DB", type: "d1", id: db },
      { name: "ORIGIN", type: "plain_text", text: origin },
      { name: "REVISION", type: "plain_text", text: sha },
    ],
  };
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append(
    "worker.js",
    new Blob([source], { type: "application/javascript+module" }),
    "worker.js",
  );
  const { deployment_id: uploaded } = z
    .object({ deployment_id: versionId })
    .parse(await api(worker, "PUT", form));
  assert.notEqual(uploaded, previousVersion, "Upload did not identify a new version");
  let last = previous;
  let lastVersion = previousVersion;
  await waitForReadback(async (signal) => {
    const current = await checkBindings(signal);
    const ready =
      current.revision === sha &&
      current.hasProject === expectedProject &&
      current.mode === outcomeMode;
    if (
      !ready &&
      (current.revision !== last.revision ||
        current.hasProject !== last.hasProject ||
        current.mode !== last.mode)
    ) {
      return { fatal: new Error("Unexpected preview revision") };
    }
    await checkSchedule(signal);
    const version = await activeVersion(signal);
    if (version !== uploaded && version !== lastVersion) {
      return { fatal: new Error("Unexpected preview deployment") };
    }
    last = current;
    lastVersion = version;
    return ready && version === uploaded ? "ready" : "stale";
  }, clock);
  const requestResult = await send(`${origin}/mcp`, { method: "POST", redirect: "error" });
  assert.equal(requestResult.status, 401);
  console.log("Verified preview", sha, uploaded);
};

/**
 * @param {(stage:string)=>Promise<void>} run - Existing preview update inside the Alchemy lifetime.
 */
export const withPreviewStage = async (run) => {
  const { default: alchemy } = await import("alchemy");
  const { FileSystemStateStore } = await import("alchemy/state");
  const app = await alchemy("parcel-tracker", {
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
export const main = async () => {
  assertContext("preview", process.env);
  const source = readFileSync(new URL("../dist/worker.js", import.meta.url));
  verifyBundle(source, process.env.TESTED_WORKER_SHA256);
  assert.equal(
    execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf-8" }).trim(),
    process.env.GITHUB_SHA,
  );
  await withPreviewStage(async (stage) => {
    await deploy(stage, process.env, source);
  });
};

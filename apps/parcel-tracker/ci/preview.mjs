import { waitForReadback } from "@personal-apps/release-readback";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { migrate, name, inspect } from "./schema.mjs";

import { z } from "zod";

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
  const checkBindings = async (signal) => {
    const { bindings } = z
      .object({ bindings: z.array(bindingSchema) })
      .parse(await api(`${worker}/settings`, "GET", undefined, signal));
    assert.deepEqual(bindings.map((b) => b.name).toSorted(), [
      "AUTH_SECRET",
      "DB",
      "ORIGIN",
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
    return text.regex(/^[a-f0-9]{40}$/u).parse(binding("REVISION").text);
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
  const previousRevision = await checkBindings();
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
  let lastRevision = previousRevision;
  let lastVersion = previousVersion;
  await waitForReadback(async (signal) => {
    const revision = await checkBindings(signal);
    if (revision !== sha && revision !== lastRevision) {
      return { fatal: new Error("Unexpected preview revision") };
    }
    await checkSchedule(signal);
    const version = await activeVersion(signal);
    if (version !== uploaded && version !== lastVersion) {
      return { fatal: new Error("Unexpected preview deployment") };
    }
    lastRevision = revision;
    lastVersion = version;
    return revision === sha && version === uploaded ? "ready" : "stale";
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

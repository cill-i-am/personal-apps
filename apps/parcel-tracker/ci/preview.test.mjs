import { z } from "zod";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { deploy, withPreviewStage, verifyBundle } from "./preview.mjs";
import { inspect, name, versions } from "./schema.mjs";

const expectedMode = (mode) => {
  if (mode === "project-add") {
    return "synthetic";
  }
  if (mode === "project-replace") {
    return "operational";
  }
  return "off";
};
const projectName = "POSTHOG_PROJECT_KEY";
const projectKey = `phc_${"a".repeat(40)}`;
const project = { name: projectName, type: "secret_text" };
const env = {
  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  CLOUDFLARE_API_TOKEN: "fixture",
  PREVIEW_D1_ID: "00000000-0000-0000-0000-000000000000",
  PREVIEW_ORIGIN: "https://parcel-tracker-preview.fixture.workers.dev",
  GITHUB_SHA: "b".repeat(40),
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: "cill-i-am/personal-apps",
  PARCEL_PREVIEW_ENABLED: "true",
  TESTED_SHA: "b".repeat(40),
  MAIN_SHA: "b".repeat(40),
  TESTED_WORKER_SHA256: "450f0af4f4c1ecc4c7180f2e364c8a59bfed69dd350fb6b47bce8641c2a37786",
};
const api = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}`;
const worker = `${api}/workers/scripts/${name}`;
const database = `${api}/d1/database/${env.PREVIEW_D1_ID}`;
const mcp = `${env.PREVIEW_ORIGIN}/mcp`;
const schedules = [{ cron: "0 */3 * * *" }];
const source = Buffer.from("export default {};\n");

const respond = (result) => Response.json({ success: true, result: z.unknown().parse(result) });
const mock = (mode) => {
  assert.ok(typeof mode === "string");
  const db = new DatabaseSync(":memory:");
  db.exec(versions.slice(0, mode === "pending" ? 2 : 3).join("\n"));
  const writes = [];
  let settingsReads = 0;
  let deploymentReads = 0;
  const calls = [];
  let current =
    {
      empty: [],
      cron: [{}],
      incorrect: [{ cron: "0 * * * *" }],
      duplicate: [...schedules, ...schedules],
    }[mode] ?? schedules;

  const observability = () => {
    if (mode === "exact") {
      return { enabled: false };
    }
    return mode === "monitoring" || (mode === "monitoring-after" && writes.length)
      ? { enabled: true }
      : undefined;
  };
  const telemetry = () => ({
    logpush: mode === "logpush",
    tail_consumers: mode === "tail" ? [{}] : [],
    observability: observability(),
  });
  const settings = () => {
    settingsReads += 1;
    if (writes.length && mode === "forbidden") {
      return new Response(null, { status: 403 });
    }
    let revision = "a".repeat(40);
    if (writes.length && mode !== "stale" && !(mode === "lag" && settingsReads === 2)) {
      revision = mode === "foreign" ? "c".repeat(40) : env.GITHUB_SHA;
    }
    if (mode === "regression" && settingsReads === 3) {
      revision = "a".repeat(40);
    }
    const hasProject =
      writes.length > 0
        ? ["project-add", "project-replace", "project-keep", "project-extra"].includes(mode)
        : ["project-keep", "project-replace", "project-loss"].includes(mode);
    const currentMode = mode === "mode-drift" ? "synthetic" : expectedMode(mode);
    const uploaded = revision === env.GITHUB_SHA;
    const modeBinding = {
      name: "OUTCOME_MODE",
      type: "plain_text",
      text: uploaded ? currentMode : "operational",
    };
    return respond({
      ...telemetry(),
      bindings: [
        ...(uploaded || hasProject ? [modeBinding] : []),
        ...(hasProject ? [project] : []),
        ...(mode === "project-type" ? [{ name: projectName, type: "plain_text" }] : []),
        {
          name: "DB",
          type: "d1",
          id:
            mode === "wrong" || (writes.length && mode === "changed") ? "wrong" : env.PREVIEW_D1_ID,
        },
        { name: "AUTH_SECRET", type: "secret_text" },
        { name: "ORIGIN", type: "plain_text", text: env.PREVIEW_ORIGIN },
        {
          name: "REVISION",
          type: "plain_text",
          text: revision,
        },
      ],
    });
  };
  const deployments = () => {
    deploymentReads += 1;
    let version_id = "1".repeat(32);
    if (
      writes.length &&
      !(mode === "lag" && deploymentReads <= 3) &&
      mode !== "oldVersion" &&
      mode !== "regression"
    ) {
      version_id = mode === "mismatch" ? "3".repeat(32) : "2".repeat(32);
    }
    return respond({
      deployments: [{ versions: [{ version_id, percentage: mode === "split" ? 50 : 100 }] }],
    });
  };
  const request = async (url, options) => {
    assert.ok(typeof url === "string");
    const init = z
      .looseObject({
        method: z.string(),
        body: z.union([z.string(), z.instanceof(FormData)]).optional(),
      })
      .parse(options);
    calls.push(`${init.method} ${url}`);
    if (init.method === "PUT") {
      writes.push(url);
    }

    if (url === mcp) {
      assert.deepEqual(init, { method: "POST", redirect: "error" });
      return new Response(null, { status: mode === "public" ? 200 : 401 });
    }
    assert.ok(url.startsWith(`${api}/`));
    if (url === `${worker}/settings`) {
      return settings();
    }
    if (url === `${worker}/schedules`) {
      assert.equal(init.method, "GET");
      if (mode === "disappearing" && writes.includes(worker)) {
        current = [];
      }
      return respond({ schedules: current });
    }
    if (url === `${worker}/deployments`) {
      return deployments();
    }
    if (url === database) {
      return respond({ uuid: env.PREVIEW_D1_ID, name });
    }
    if (url === `${database}/query`) {
      assert.equal(typeof init.body, "string");
      const { sql } = z.object({ sql: z.string() }).parse(JSON.parse(init.body));
      assert.equal(sql, inspect, "release must never submit DDL");
      if (mode === "error") {
        return respond([{ success: false }]);
      }
      return respond([{ success: true, results: db.prepare(sql).all() }]);
    }
    assert.ok(url === worker && init.method === "PUT");
    assert.ok(init.body instanceof FormData);
    const part = init.body.get("metadata");
    if (!(part instanceof Blob)) {
      throw new TypeError("Missing metadata");
    }
    const metadata = z
      .object({
        keep_bindings: z.array(z.string()),
        bindings: z.array(
          z.object({ name: z.string(), type: z.string(), text: z.string().optional() }),
        ),
      })
      .parse(JSON.parse(await part.text()));
    assert.deepEqual(
      metadata.bindings.filter((item) => item.name === "OUTCOME_MODE"),
      [{ name: "OUTCOME_MODE", type: "plain_text", text: expectedMode(mode) }],
    );
    assert.deepEqual(metadata.keep_bindings, ["secret_text"]);
    assert.deepEqual(
      metadata.bindings.filter((item) => item.name === projectName),
      ["project-add", "project-replace"].includes(mode) ? [{ ...project, text: projectKey }] : [],
    );
    assert.ok(!metadata.bindings.some((item) => item.name === "AUTH_SECRET"));
    assert.equal(metadata.bindings.find((b) => b.name === "REVISION").text, env.GITHUB_SHA);
    const script = init.body.get("worker.js");
    assert.ok(script instanceof Blob);
    assert.equal(script.type, "application/javascript+module");
    assert.deepEqual(Buffer.from(await script.arrayBuffer()), source);
    if (mode === "failed") {
      return new Response(null, { status: 503 });
    }
    return respond({ deployment_id: "2".repeat(32) });
  };
  return { request, writes, calls };
};

await test("preview publishes one verified version", async () => {
  const { request, writes, calls } = mock("exact");
  await withPreviewStage(async (stage) => {
    await deploy(stage, env, source, request);
  });
  assert.deepEqual(writes, [worker]);
  assert.deepEqual(calls.slice(-5), [
    `PUT ${worker}`,
    `GET ${worker}/settings`,
    `GET ${worker}/schedules`,
    `GET ${worker}/deployments`,
    `POST ${mcp}`,
  ]);
});

const scheduleRead = `GET ${worker}/schedules`;
await Promise.all(
  Array.from(
    [
      ["monitoring", /Invalid preview observability/u, `GET ${worker}/settings`],
      ["logpush", /Invalid preview observability/u, `GET ${worker}/settings`],
      ["tail", /Invalid preview observability/u, `GET ${worker}/settings`],
      ["wrong", /Invalid preview bindings/u, `GET ${worker}/settings`],
      ["empty", /Invalid preview schedule/u, scheduleRead],
      ["cron", /Invalid preview schedule/u, scheduleRead],
      ["incorrect", /Invalid preview schedule/u, scheduleRead],
      ["duplicate", /Invalid preview schedule/u, scheduleRead],
      ["pending", /Pending migration/u, `POST ${database}/query`],
      ["error", /Preview D1 query failed/u, `POST ${database}/query`],
      ["production", /Invalid preview context/u, undefined],
    ],
    async ([mode, reason, last]) => {
      await test(`stop before upload: ${mode}`, async () => {
        const { request, writes, calls } = mock(mode);
        await assert.rejects(
          deploy(mode === "production" ? mode : "preview", env, source, request),
          reason,
        );
        assert.equal(calls.at(-1), last);
        assert.deepEqual(writes, []);
      });
    },
  ),
);

await Promise.all(
  Array.from(
    [
      ["disappearing", /Invalid preview schedule/u, scheduleRead],
      ["mismatch", /Unexpected preview deployment/u, `GET ${worker}/deployments`],
      ["public", /200 !== 401/u, `POST ${mcp}`],
    ],
    async ([mode, reason, last]) => {
      await test(`reject after upload: ${mode}`, async () => {
        const { request, writes, calls } = mock(mode);
        await assert.rejects(deploy("preview", env, source, request), reason);
        assert.deepEqual(writes, [worker]);
        assert.equal(calls.at(-1), last);
      });
    },
  ),
);

await test("malformed PUT still counts as an attempt", async () => {
  const { request, writes } = mock("wrong");
  await assert.rejects(request(worker, { method: "PUT", body: new FormData() }), TypeError);
  assert.deepEqual(writes, [worker]);
});

await test("reject untrusted preview inputs before contacting the provider", async () => {
  const { calls, request } = mock("exact");
  await Promise.all(
    Array.from(
      [
        { GITHUB_REPOSITORY: "cill-i-am/parcel-tracker" },
        { GITHUB_REPOSITORY: "fixture/personal-apps" },
        { GITHUB_EVENT_NAME: "pull_request" },
        { GITHUB_REF: "refs/heads/topic" },
        { PARCEL_PREVIEW_ENABLED: undefined },
        { PARCEL_PREVIEW_ENABLED: "false" },
        { TESTED_SHA: "a".repeat(40) },
        { MAIN_SHA: "a".repeat(40) },
        { GITHUB_SHA: "main", TESTED_SHA: "main", MAIN_SHA: "main" },
      ],
      async (override) => {
        await assert.rejects(
          deploy("preview", { ...env, ...override }, source, request),
          /Invalid preview context/u,
        );
      },
    ),
  );
  await assert.rejects(deploy("preview", env, Buffer.from("changed"), request), /digest mismatch/u);
  assert.deepEqual(calls, []);
});
await test("require the tested Worker digest", () => {
  const digest = "450f0af4f4c1ecc4c7180f2e364c8a59bfed69dd350fb6b47bce8641c2a37786";
  verifyBundle(source, digest);
  assert.throws(() => {
    verifyBundle(source, undefined);
  }, /digest mismatch/u);
  assert.throws(() => {
    verifyBundle(Buffer.from("changed"), digest);
  }, /digest mismatch/u);
});

await test("only the observed prior revision and version can lag behind upload", async () => {
  const { request, writes, calls } = mock("lag");
  const sleeps = [];
  await deploy("preview", env, source, request, {
    now: () => 0,
    sleep: async (ms) => {
      sleeps.push(ms);
      await Promise.resolve();
    },
  });
  assert.deepEqual(writes, [worker]);
  assert.deepEqual(sleeps, [500, 1000]);
  assert.deepEqual(calls.slice(calls.indexOf(`PUT ${worker}`) + 1), [
    ...Array.from({ length: 3 }, () => [
      `GET ${worker}/settings`,
      scheduleRead,
      `GET ${worker}/deployments`,
    ]).flat(),
    `POST ${mcp}`,
  ]);
});
await Promise.all(
  Array.from(
    [
      ["stale", /timed out/u, 5],
      ["oldVersion", /timed out/u, 5],
      ["foreign", /Unexpected preview revision/u, 0],
      ["changed", /Invalid preview bindings/u, 0],
      ["monitoring-after", /Invalid preview observability/u, 0],
      ["failed", /503/u, 0],
      ["forbidden", /403/u, 0],
      ["regression", /Unexpected preview revision/u, 1],
      ["split", /Unexpected preview deployment/u, 0],
    ],
    async ([mode, reason, count]) => {
      await test(`bounded readback: ${mode}`, async () => {
        const { request, writes, calls } = mock(mode);
        let sleeps = 0;
        await assert.rejects(
          deploy("preview", env, source, request, {
            now: () => 0,
            sleep: async () => {
              sleeps += 1;
              await Promise.resolve();
            },
          }),
          reason,
        );
        assert.equal(sleeps, count);
        assert.deepEqual(writes, mode === "split" ? [] : [worker]);
        assert.ok(!calls.includes(`POST ${mcp}`));
        if (mode === "failed") {
          assert.equal(calls.at(-1), `PUT ${worker}`);
        }
      });
    },
  ),
);

await Promise.all(
  [
    "project-add",
    "project-replace",
    "project-keep",
    "project-loss",
    "project-extra",
    "project-type",
    "project-invalid",
    "mode-drift",
  ].map(async (mode) => {
    await test(`Parcel secret transition: ${mode}`, async () => {
      const { request, writes, calls } = mock(mode);
      const configured = ["project-add", "project-replace"].includes(mode) ? projectKey : "";
      const key = mode === "project-invalid" ? "phx_invalid" : configured;
      const run = deploy(
        "preview",
        { ...env, OUTCOME_MODE: expectedMode(mode), POSTHOG_PROJECT_KEY: key },
        source,
        request,
      );
      if (mode === "project-invalid" || mode === "project-type") {
        await assert.rejects(
          run,
          mode === "project-invalid" ? /Invalid PostHog project key/u : /Invalid preview bindings/u,
        );
        assert.deepEqual(writes, []);
        return;
      }
      if (mode === "project-loss" || mode === "project-extra" || mode === "mode-drift") {
        await assert.rejects(run, /Unexpected preview revision/u);
      } else {
        await run;
        assert.ok(calls.includes(`POST ${mcp}`));
      }
      assert.deepEqual(writes, [worker]);
    });
  }),
);

await test("reject malformed mode and arming without CI key before preflight", async () => {
  const { request, calls } = mock("exact");
  await Promise.all(
    ["unknown", "operational", "synthetic"].map(async (mode) => {
      await assert.rejects(
        deploy("preview", { ...env, OUTCOME_MODE: mode }, source, request),
        /outcome mode/u,
      );
    }),
  );
  assert.deepEqual(calls, []);
});

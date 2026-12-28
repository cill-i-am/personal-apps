import { z } from "zod";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { deploy, withPreviewStage, verifyBundle } from "./preview.mjs";
import { inspect, name, versions } from "./schema.mjs";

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
  const calls = [];
  let current =
    {
      empty: [],
      cron: [{}],
      incorrect: [{ cron: "0 * * * *" }],
      duplicate: [...schedules, ...schedules],
    }[mode] ?? schedules;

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
      return respond({
        bindings: [
          {
            name: "DB",
            type: "d1",
            id: mode === "wrong" ? "wrong" : env.PREVIEW_D1_ID,
          },
          { name: "AUTH_SECRET", type: "secret_text" },
          { name: "ORIGIN", text: env.PREVIEW_ORIGIN },
          {
            name: "REVISION",
            text: writes.includes(worker) ? env.GITHUB_SHA : "previous",
          },
        ],
      });
    }
    if (url === `${worker}/schedules`) {
      assert.equal(init.method, "GET");
      if (mode === "disappearing" && writes.includes(worker)) {
        current = [];
      }
      return respond({ schedules: current });
    }
    if (url === `${worker}/deployments`) {
      const version_id = mode === "mismatch" ? "other" : "abc";
      return respond({
        deployments: [{ versions: [{ version_id, percentage: 100 }] }],
      });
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
        bindings: z.array(z.object({ name: z.string(), text: z.string().optional() })),
      })
      .parse(JSON.parse(await part.text()));
    assert.deepEqual(metadata.keep_bindings, ["secret_text"]);
    assert.equal(metadata.bindings.find((b) => b.name === "REVISION").text, env.GITHUB_SHA);
    const script = init.body.get("worker.js");
    assert.ok(script instanceof Blob);
    assert.equal(script.type, "application/javascript+module");
    assert.deepEqual(Buffer.from(await script.arrayBuffer()), source);
    return respond({ deployment_id: "abc" });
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

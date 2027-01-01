import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Schema } from "effect";
import { http } from "msw";
import { setupServer } from "msw/node";
import { deploy, schemaFingerprint, withPreviewStage } from "../../ci/preview.ts";

const initialVersion = "10000000-0000-0000-0000-000000000001";
const nextVersion = "10000000-0000-0000-0000-000000000002";
const foreignVersion = "10000000-0000-0000-0000-000000000003";
const account = "a".repeat(32);
const prior = "b".repeat(40);
const sha = "c".repeat(40);
const worker = "board-fixture";
const dbId = "20000000-0000-0000-0000-000000000001";
const namespace = "d".repeat(32);
const bucket = "board-fixture-files";
const origin = "https://board-fixture.example.workers.dev";
const registry = ["actorA", "actorB", "actorC"];
const source = new TextEncoder().encode("export default {};\n");
const schemaSql =
  "SELECT type,name,sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' ORDER BY type,name";
const journalSql = "SELECT name,hash FROM __alchemy_migrations ORDER BY id";
const migrationHash = "e".repeat(64);
const migrationName = "synthetic.sql";
const database = new DatabaseSync(":memory:");
database.exec(readFileSync(new URL("../migrations/synthetic-auth.sql", import.meta.url), "utf-8"));
database.exec(
  "CREATE TABLE __alchemy_migrations(name TEXT, hash TEXT); CREATE TABLE _cf_KV(key TEXT);",
);
const rows = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ type: Schema.String, name: Schema.String, sql: Schema.String })),
)(database.prepare(schemaSql).all());
database.close();
const config = {
  workerName: worker,
  authDatabaseId: dbId,
  authDatabaseName: "board-fixture-auth",
  boardNamespaceId: namespace,
  attachmentBucket: bucket,
  origin,
  schemaSha256: schemaFingerprint(rows),
  migrationName,
  migrationSha256: migrationHash,
  initialVersion,
  initialRevision: prior,
};
const expectedMode = (mode: string) => {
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
  GITHUB_REPOSITORY: "cill-i-am/personal-apps",
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "push",
  GITHUB_SHA: sha,
  MAIN_SHA: sha,
  TESTED_SHA: sha,
  AGENT_BOARD_PREVIEW_ENABLED: "true",
  TESTED_WORKER_SHA256: createHash("sha256").update(source).digest("hex"),
  CLOUDFLARE_ACCOUNT_ID: account,
  CLOUDFLARE_API_TOKEN: "synthetic-only",
  BOARD_PREVIEW_CONFIG: JSON.stringify(config),
  BOARD_ACTORS: JSON.stringify(registry),
};
const path = `https://api.cloudflare.com/client/v4/accounts/${account}`;
const target = `${path}/workers/scripts/${worker}`;
const exportsTarget = `${path}/workers/workers/${worker}/versions`;
const boardExports = { Board: { type: "durable-object", storage: "sqlite" } };
const uploadTarget = `${target}?bindings_inherit=strict`;
const databasePath = `${path}/d1/database/${dbId}`;
const runtime = {
  compatibility_date: "2026-12-17",
  compatibility_flags: ["nodejs_compat", "new_module_registry"],
  usage_model: "standard",
};
const tags = [
  `alchemy:stack:${worker}`,
  "alchemy:stage:preview",
  "alchemy:id:AgentBoard",
  "alchemy:dos:BOARD=Board",
];
const plaintext = (name: string, value: string) => ({ name, type: "plain_text", text: value });
interface FixtureBinding {
  name: string;
  type: string;
  text?: string;
  id?: string;
  database_id?: string;
  class_name?: string;
  namespace_id?: string;
  bucket_name?: string;
}
const initialBindings: FixtureBinding[] = [
  plaintext("ALCHEMY_CLOUDFLARE_ACCOUNT_ID", account),
  plaintext("ALCHEMY_PHASE", "up"),
  plaintext("ALCHEMY_STACK_NAME", worker),
  plaintext("ALCHEMY_STAGE", "preview"),
  plaintext("ALCHEMY_WORKER_NAME", worker),
  plaintext("AUTH_ORIGIN", origin),
  plaintext("CALLBACKS", JSON.stringify({ actorB: "https://fixture.invalid/callback" })),
  plaintext("REVISION", prior),
  { name: "AUTH_DB", type: "d1", id: dbId, database_id: dbId },
  { name: "BOARD", type: "durable_object_namespace", class_name: "Board", namespace_id: namespace },
  { name: "FILES", type: "r2_bucket", bucket_name: bucket },
  { name: "BETTER_AUTH_SECRET", type: "secret_text" },
  { name: "OWNER_ENROLLMENT_SECRET", type: "secret_text" },
];
const respond = (result: unknown) => Response.json({ success: true, result });
const Metadata = Schema.Struct({
  main_module: Schema.String,
  exports: Schema.Record(Schema.String, Schema.Unknown),
  compatibility_date: Schema.String,
  compatibility_flags: Schema.Array(Schema.String),
  usage_model: Schema.String,
  tags: Schema.Array(Schema.String),
  keep_bindings: Schema.Array(Schema.String),
  bindings: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      type: Schema.String,
      text: Schema.optional(Schema.String),
      version_id: Schema.optional(Schema.String),
    }),
  ),
});
const changeBinding = (item: (typeof initialBindings)[number], mode: string) => {
  if (mode === "wrong-do" && item.name === "BOARD") {
    return { ...item, namespace_id: "0".repeat(32) };
  }
  if (mode === "wrong-origin" && item.name === "AUTH_ORIGIN") {
    return plaintext(item.name, "https://other.invalid");
  }
  if (mode === "bad-callback" && item.name === "CALLBACKS") {
    return plaintext(item.name, '{"actorB":"http://fixture.invalid"}');
  }
  return item;
};
const configuredBindings = (base: typeof initialBindings, mode: string) => {
  if (mode === "project-type") {
    return [...base, plaintext(projectName, "fixture")];
  }
  if (["project-replace", "project-keep", "project-loss"].includes(mode)) {
    return [...base, project, plaintext("OUTCOME_MODE", "operational")];
  }
  if (mode === "existing" || mode === "untrusted") {
    return [...base, { name: "BOARD_ACTORS", type: "secret_text" }];
  }
  if (mode === "missing-secret") {
    return base.filter((item) => item.name !== "BETTER_AUTH_SECRET");
  }
  if (mode === "unknown-binding") {
    return [...base, plaintext("unexpected", "fixture")];
  }
  return base;
};
const fixture = (mode = "ok") => {
  const writes: string[] = [];
  const calls: string[] = [];
  let active = initialVersion;
  let settingsReads = 0;
  const base = initialBindings.map((item) => changeBinding(item, mode));
  const previous = configuredBindings(base, mode);
  let bindings = previous;
  const post = () => writes.length > 0;
  const readAttempt = () => settingsReads - 2;
  const laggedSettings = () =>
    post() &&
    (mode === "persistent-stale" ||
      (mode === "stale" && readAttempt() === 1) ||
      (mode === "settings-lag" && readAttempt() === 1) ||
      (mode === "version-regression" && readAttempt() < 3) ||
      (mode === "settings-regression" && readAttempt() === 2));
  const laggedVersion = () =>
    post() &&
    (mode === "persistent-stale" ||
      (mode === "stale" && readAttempt() === 1) ||
      (mode === "version-lag" && readAttempt() === 1) ||
      (mode === "settings-regression" && readAttempt() === 1) ||
      (mode === "version-regression" && readAttempt() === 2));
  const answerQuery = async (request: Request) => {
    assert.equal(request.method, "POST");
    const query = Schema.decodeUnknownSync(Schema.Struct({ sql: Schema.String }))(
      await request.json(),
    );
    if (query.sql === schemaSql) {
      return respond([
        {
          success: true,
          results:
            mode === "schema-drift" || (mode === "post-schema-drift" && post())
              ? rows.slice(1)
              : rows,
        },
      ]);
    }
    assert.equal(query.sql, journalSql);
    return respond([
      {
        success: true,
        results: [
          {
            name: migrationName,
            hash:
              mode === "journal-drift" || (mode === "post-journal-drift" && post())
                ? "f".repeat(64)
                : migrationHash,
          },
        ],
      },
    ]);
  };
  const upload = async (request: Request) => {
    assert.ok(request.url === uploadTarget && request.method === "PUT");
    const form = await request.formData();
    writes.push(request.url);
    const metadata = form.get("metadata");
    const file = form.get("hosted.mjs");
    assert.ok(metadata instanceof Blob && file instanceof Blob);
    const raw: unknown = JSON.parse(await metadata.text());
    const parsed = Schema.decodeUnknownSync(Metadata)(raw);
    assert.equal(parsed.main_module, "hosted.mjs");
    assert.deepEqual(parsed.exports, boardExports);
    assert.deepEqual(
      parsed.bindings.filter((item) => item.name === "OUTCOME_MODE"),
      [{ name: "OUTCOME_MODE", type: "plain_text", text: expectedMode(mode) }],
    );
    assert.deepEqual(parsed.keep_bindings, ["secret_text"]);
    assert.deepEqual(
      parsed.bindings.filter((item) => item.name === projectName),
      ["project-add", "project-replace"].includes(mode) ? [{ ...project, text: projectKey }] : [],
    );
    assert.ok(
      raw !== null && typeof raw === "object" && !("migrations" in raw) && !("routes" in raw),
    );
    assert.equal(
      parsed.bindings.find((item) => item.name === "BOARD_ACTORS")?.text,
      JSON.stringify(registry),
    );
    for (const name of ["AUTH_DB", "BOARD", "FILES"]) {
      assert.deepEqual(
        parsed.bindings.find((item) => item.name === name),
        {
          name,
          type: "inherit",
          version_id: "latest",
        },
      );
    }
    if (mode === "rejected-upload") {
      return Response.json(
        { success: false, errors: [{ code: 10_021, message: "private fixture value" }] },
        { status: 400 },
      );
    }
    assert.equal(parsed.bindings.find((item) => item.name === "REVISION")?.text, sha);
    assert.ok(
      !parsed.bindings.some((item) =>
        ["BETTER_AUTH_SECRET", "OWNER_ENROLLMENT_SECRET"].includes(item.name),
      ),
    );
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), source);
    bindings = [
      ...base.filter((item) => item.name !== "REVISION"),
      ...(["project-add", "project-replace", "project-keep", "project-extra"].includes(mode)
        ? [project]
        : []),
      plaintext("REVISION", sha),
      plaintext("OUTCOME_MODE", mode === "mode-drift" ? "synthetic" : expectedMode(mode)),
      { name: "BOARD_ACTORS", type: "secret_text" },
    ];
    if (mode === "post-drift") {
      bindings = bindings.filter((item) => item.name !== "BETTER_AUTH_SECRET");
    }
    active = mode === "foreign-active" ? foreignVersion : nextVersion;
    if (mode === "foreign-revision") {
      bindings = bindings.map((item) =>
        item.name === "REVISION" ? plaintext(item.name, "f".repeat(40)) : item,
      );
    }
    if (mode === "post-binding-drift") {
      bindings = bindings.map((item) =>
        item.name === "FILES" ? { ...item, bucket_name: "other-bucket" } : item,
      );
    }
    return respond({ deployment_id: mode === "same-ack" ? initialVersion : nextVersion });
  };
  const answerVersion = (input: string) => {
    const effectiveVersion = laggedVersion() ? initialVersion : active;
    assert.equal(input, `${target}/versions/${effectiveVersion}`);
    const versionBindings = effectiveVersion === initialVersion ? previous : bindings;
    return respond({
      id: effectiveVersion,
      resources: {
        bindings:
          mode === "version-binding-drift" && post()
            ? versionBindings.filter((item) => item.name !== "BETTER_AUTH_SECRET")
            : versionBindings,
        script_runtime: runtime,
      },
    });
  };
  const answerDeployments = () =>
    respond({
      deployments: [
        {
          versions: [
            {
              version_id: laggedVersion() ? initialVersion : active,
              percentage: mode === "mixed" || (mode === "post-mixed" && post()) ? 80 : 100,
            },
          ],
        },
      ],
    });
  const answerExports = (input: string) => {
    const effectiveVersion = laggedVersion() ? initialVersion : active;
    assert.equal(input, `${exportsTarget}/${effectiveVersion}`);
    return respond({
      id: effectiveVersion,
      exports:
        mode === "export-drift" || (mode === "post-export-drift" && post())
          ? { Board: { type: "durable-object", storage: "legacy-kv" } }
          : boardExports,
    });
  };
  const handle = async (request: Request) => {
    const input = request.url;
    const { method } = request;
    calls.push(`${method} ${input}`);
    if (input === `${origin}/mcp`) {
      assert.equal(method, "POST");
      return new Response(null, { status: mode === "public" ? 200 : 401 });
    }
    if (input === `${target}/settings`) {
      settingsReads += 1;
      if (mode === "race" && settingsReads > 1) {
        active = nextVersion;
      }
      return respond({
        ...runtime,
        tags,
        placement: {},
        tail_consumers: [],
        logpush: false,
        bindings: laggedSettings() ? previous : bindings,
        ...(mode === "unknown-setting" ? { unexpected: true } : {}),
      });
    }
    if (input === `${target}/deployments`) {
      return answerDeployments();
    }
    if (input.startsWith(`${exportsTarget}/`)) {
      return answerExports(input);
    }
    if (input === `${target}/versions?per_page=1`) {
      return respond({ items: [{ id: mode === "newer-draft" ? foreignVersion : active }] });
    }
    if (input.startsWith(`${target}/versions/`)) {
      return answerVersion(input);
    }
    if (input === `${target}/subdomain`) {
      return respond({ enabled: true, previews_enabled: mode === "post-route" && post() });
    }
    if (input === `${target}/schedules`) {
      return respond({
        schedules: mode === "post-schedule" && post() ? [{ cron: "0 * * * *" }] : [],
      });
    }
    if (input === databasePath) {
      return respond({ uuid: dbId, name: config.authDatabaseName });
    }
    if (input === `${databasePath}/query`) {
      return await answerQuery(request);
    }
    return await upload(request);
  };
  const server = setupServer(http.all("*", async ({ request }) => await handle(request)));
  return { server, writes, calls };
};

await test("Board verifies private registry and exact existing metadata, preserves secret bindings, and uploads only the tested module", async (t) => {
  const fake = fixture();
  fake.server.listen({ onUnhandledFrame: "error" });
  t.after(() => {
    fake.server.close();
  });
  await deploy("preview", env, source);
  assert.deepEqual(fake.writes, [uploadTarget]);
  assert.ok(
    fake.calls.includes(`GET ${target}/versions/${initialVersion}`) &&
      fake.calls.includes(`GET ${target}/versions/${nextVersion}`),
  );
  assert.equal(fake.calls.filter((call) => call === `POST ${databasePath}/query`).length, 4);
});
await test("an established Board can release only a trusted ancestor revision", async (t) => {
  const fake = fixture("existing");
  fake.server.listen({ onUnhandledFrame: "error" });
  t.after(() => {
    fake.server.close();
  });
  await deploy("preview", env, source, (previous, next) => previous === prior && next === sha);
  assert.deepEqual(fake.writes, [uploadTarget]);
});
await Promise.all(
  [
    "wrong-do",
    "wrong-origin",
    "bad-callback",
    "missing-secret",
    "unknown-binding",
    "unknown-setting",
    "mixed",
    "race",
    "schema-drift",
    "journal-drift",
    "untrusted",
    "newer-draft",
    "export-drift",
  ].map(async (mode) => {
    await test(`Board refuses ${mode} before upload`, async (t) => {
      const fake = fixture(mode);
      fake.server.listen({ onUnhandledFrame: "error" });
      t.after(() => {
        fake.server.close();
      });
      await assert.rejects(deploy("preview", env, source));
      assert.deepEqual(fake.writes, []);
    });
  }),
);
await Promise.all(
  [
    { AGENT_BOARD_PREVIEW_ENABLED: "false" },
    { OUTCOME_MODE: "unknown" },
    { OUTCOME_MODE: "operational" },
    { OUTCOME_MODE: "synthetic", POSTHOG_PROJECT_KEY: "" },
    { GITHUB_REPOSITORY: "fork/project" },
    { GITHUB_REF: "refs/heads/topic" },
    { GITHUB_EVENT_NAME: "pull_request" },
    { MAIN_SHA: prior },
    { TESTED_WORKER_SHA256: "f".repeat(64) },
    { BOARD_ACTORS: JSON.stringify(["actorB", "actorA", "actorC"]) },
  ].map(async (override) => {
    await test(`Board rejects invalid ${Object.keys(override).join(",")}`, async (t) => {
      const fake = fixture();
      fake.server.listen({ onUnhandledFrame: "error" });
      t.after(() => {
        fake.server.close();
      });
      await assert.rejects(deploy("preview", { ...env, ...override }, source));
      assert.deepEqual(fake.writes, []);
    });
  }),
);
await Promise.all(
  ["post-drift", "public"].map(async (mode) => {
    await test(`Board stops after a single upload if ${mode} verification fails`, async (t) => {
      const fake = fixture(mode);
      fake.server.listen({ onUnhandledFrame: "error" });
      t.after(() => {
        fake.server.close();
      });
      await assert.rejects(deploy("preview", env, source));
      assert.deepEqual(fake.writes, [uploadTarget]);
    });
  }),
);
const elapsedClock = () => {
  let time = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    clock: {
      now: () => time,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        time += ms;
        await Promise.resolve();
      },
    },
  };
};
await Promise.all(
  ["stale", "settings-lag", "version-lag"].map(async (mode) => {
    await test(`Board tolerates exactly known stale metadata (${mode}) without re-upload`, async (t) => {
      const fake = fixture(mode);
      fake.server.listen({ onUnhandledFrame: "error" });
      t.after(() => {
        fake.server.close();
      });
      const elapsed = elapsedClock();
      await deploy("preview", env, source, undefined, elapsed.clock);
      assert.deepEqual(fake.writes, [uploadTarget]);
      assert.deepEqual(elapsed.sleeps, [500]);
      assert.equal(fake.calls.filter((call) => call === `POST ${databasePath}/query`).length, 4);
      assert.equal(fake.calls.filter((call) => call === `POST ${origin}/mcp`).length, 1);
    });
  }),
);
await test("Board stops after six stale reads and one PUT", async (t) => {
  const fake = fixture("persistent-stale");
  fake.server.listen({ onUnhandledFrame: "error" });
  t.after(() => {
    fake.server.close();
  });
  const elapsed = elapsedClock();
  await assert.rejects(deploy("preview", env, source, undefined, elapsed.clock), /timed out/u);
  assert.deepEqual(fake.writes, [uploadTarget]);
  assert.deepEqual(elapsed.sleeps, [500, 1000, 2000, 4000, 8000]);
  assert.equal(fake.calls.filter((call) => call === `GET ${target}/settings`).length, 8);
  assert.equal(fake.calls.filter((call) => call === `POST ${databasePath}/query`).length, 2);
  assert.ok(!fake.calls.includes(`POST ${origin}/mcp`));
});
await Promise.all(
  [
    "foreign-active",
    "foreign-revision",
    "post-binding-drift",
    "version-binding-drift",
    "post-mixed",
    "post-route",
    "post-schedule",
    "same-ack",
    "post-schema-drift",
    "post-journal-drift",
    "post-export-drift",
    "settings-regression",
    "version-regression",
  ].map(async (mode) => {
    await test(`Board fails closed on ${mode} after a single PUT`, async (t) => {
      const fake = fixture(mode);
      fake.server.listen({ onUnhandledFrame: "error" });
      t.after(() => {
        fake.server.close();
      });
      const elapsed = elapsedClock();
      await assert.rejects(deploy("preview", env, source, undefined, elapsed.clock));
      assert.deepEqual(fake.writes, [uploadTarget]);
      assert.deepEqual(elapsed.sleeps, mode.endsWith("regression") ? [500] : []);
      assert.ok(!fake.calls.includes(`POST ${origin}/mcp`));
    });
  }),
);
await test("Board reports only provider status and numeric error codes on a rejected upload", async (t) => {
  const fake = fixture("rejected-upload");
  fake.server.listen({ onUnhandledFrame: "error" });
  t.after(() => {
    fake.server.close();
  });
  await assert.rejects(
    deploy("preview", env, source),
    new Error("Board provider PUT failed (HTTP 400; codes 10021)"),
  );
  assert.deepEqual(fake.writes, [uploadTarget]);
  assert.ok(!fake.calls.includes(`POST ${origin}/mcp`));
});
await test("Board Alchemy scope is isolated preview only", async () => {
  await withPreviewStage(async (stage) => {
    assert.equal(stage, "preview");
    await Promise.resolve();
  });
});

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
    await test(`Board secret transition: ${mode}`, async (t) => {
      const fake = fixture(mode);
      fake.server.listen({ onUnhandledFrame: "error" });
      t.after(() => {
        fake.server.close();
      });
      const configured = ["project-add", "project-replace"].includes(mode) ? projectKey : "";
      const key = mode === "project-invalid" ? "phx_invalid" : configured;
      const run = deploy(
        "preview",
        { ...env, OUTCOME_MODE: expectedMode(mode), POSTHOG_PROJECT_KEY: key },
        source,
      );
      if (mode === "project-invalid" || mode === "project-type") {
        await assert.rejects(
          run,
          mode === "project-invalid" ? /Invalid PostHog project key/u : /secret binding types/u,
        );
        assert.deepEqual(fake.writes, []);
        return;
      }
      if (mode === "project-loss" || mode === "project-extra" || mode === "mode-drift") {
        await assert.rejects(run, /Unexpected Board revision/u);
      } else {
        await run;
        assert.ok(fake.calls.includes(`POST ${origin}/mcp`));
      }
      assert.deepEqual(fake.writes, [uploadTarget]);
    });
  }),
);

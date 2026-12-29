import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Schema } from "effect";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { expect, it, vi } from "vitest";

import { SessionReport } from "../src/session.js";
import { flow, providerStation, support } from "@personal/sigen/test-fixtures/provider";
import { Command } from "@personal/sigen/controls";
import { bundleWorker } from "./worker-bundle.js";

const owner = "a".repeat(64);
const operator = "b".repeat(64);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = (value: string) => JSON.stringify({ _tag: "Redacted", value });

it("runs the actual Sigen bundle, encrypted RPC and three scheduled renewals in workerd", async () => {
  const bundle = await Effect.runPromise(bundleWorker());
  for (const file of bundle.files.filter((candidate) => candidate.path.endsWith(".js"))) {
    const text =
      typeof file.content === "string" ? file.content : new TextDecoder().decode(file.content);
    expect(text.includes("SIGEN_OWNER_LIMIT_NAMESPACE_ID")).toBe(false);
  }
  const persistence = await mkdtemp(path.join(tmpdir(), "sigen-runtime-"));
  let renewals = 0;
  let lastProviderTrafficAt = 0;
  const observedRenewals = Promise.withResolvers<undefined>();
  const recordRenewal = () => {
    renewals += 1;
    if (renewals === 3) {
      observedRenewals.resolve(undefined);
    }
  };
  let solarPowerLimit = "4294967.295";
  let physicalWrites = 0;
  const makeRuntime = (
    controlsEnabled = false,
    requestLimit = 100,
    dataPath = path.join(persistence, "main"),
  ) =>
    new Miniflare(
      convertV4MiniflareOptions({
        bindings: {
          ALCHEMY_CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
          ALCHEMY_PHASE: "runtime",
          ALCHEMY_STACK_NAME: "SigenApi",
          ALCHEMY_STAGE: "prod",
          ALCHEMY_WORKER_NAME: "sigen-api",
          SIGEN_CONTROLS_ENABLED: secret(String(controlsEnabled)),
          SIGEN_ENABLED_OPERATIONS: secret("set_solar_power_limit"),
          SIGEN_OPERATOR_TOKEN_SHA256: secret(hash(operator)),
          SIGEN_OWNER_TOKEN_SHA256: secret(hash(owner)),
          SIGEN_SESSION_ENCRYPTION_KEY: secret("c".repeat(64)),
        },
        compatibilityDate: "2026-10-19",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: {
          SigenAccountObject: {
            className: "SigenAccountObject",
            useSQLite: true,
          },
        },
        host: "127.0.0.1",
        modules: bundle.files
          .filter((file) => file.path.endsWith(".js"))
          .map((file) => ({
            contents: file.content,
            path: file.path,
            type: "ESModule" as const,
          })),
        modulesRoot: path.dirname(bundle.files[0].path),
        outboundService: async (request) => {
          lastProviderTrafficAt = Date.now();
          const url = new URL(request.url);
          expect(url.origin).toBe("https://api-eu.sigencloud.com");
          expect(request.headers.get("user-agent")).toBe("meal-planner-sigen/0.1.0");
          if (url.pathname === "/auth/oauth/token") {
            const form = new URLSearchParams(await request.text());
            if (form.get("username") === "rejected@example.invalid") {
              return new Response("SECRET provider rejection", {
                status: 403,
              });
            }
            if (form.get("grant_type") === "refresh_token") {
              expect(form.get("refresh_token")).toBe(`refresh-${renewals}`);
              recordRenewal();
            } else {
              expect(form.get("grant_type")).toBe("password");
              expect(form.get("password")).toBe("j3mt5AZfuod5x8dqQ9vkdnBpEvm+czjVht/eJ5+YKyc=");
            }
            return Response.json({
              access_token: `access-${renewals}`,
              expires_in: renewals < 3 ? 61 : 3600,
              refresh_token: `refresh-${renewals}`,
            });
          }
          expect(request.headers.get("authorization")).toBe(`Bearer access-${renewals}`);
          if (url.pathname === "/device/owner/station/home") {
            return Response.json({
              code: 0,
              data: providerStation(1),
            });
          }
          expect(request.headers.get("sg-pkg")).toBe("sigen_app");
          if (url.pathname !== "/data-process/station/backup-event") {
            expect(request.headers.has("sg-app-version")).toBe(false);
            expect(request.headers.has("sg-v")).toBe(false);
          }
          if (url.pathname === "/device/sigen/station/energyflow") {
            return Response.json({
              code: 0,
              data: flow,
            });
          }
          if (url.pathname === "/device/energy-profile/solar/limit/12345") {
            return Response.json({
              code: 0,
              data: { powerLimit: solarPowerLimit },
            });
          }
          if (url.pathname === "/device/energy-profile/solar/limit" && request.method === "PUT") {
            const body = Schema.decodeUnknownSync(Schema.Struct({ powerLimit: Schema.String }))(
              await request.json(),
            );
            solarPowerLimit = body.powerLimit;
            physicalWrites += 1;
            return Response.json({ code: 0, data: null });
          }
          if (url.pathname === "/device/energy-profile/support/12345") {
            return Response.json({
              code: 0,
              data: support,
            });
          }
          if (url.pathname === "/device/energy-profile/support/upgradeEms/12345") {
            return Response.json({ code: 0, data: true });
          }
          if (url.pathname === "/device/energy-profile/battery/discharge/priority/12345") {
            return Response.json({
              code: 0,
              data: { priority: ["pv", "grid"] },
            });
          }
          if (url.pathname === "/data-process/station/backup-event") {
            expect(request.headers.get("sg-app-version")).toBe("4.1.0");
            expect(request.headers.get("sg-v")).toBe("4.1.0");
            return Response.json({
              code: 0,
              data: {
                backupHistoryDetailVOIpage: {
                  current: 1,
                  pages: 1,
                  records: [
                    {
                      backupType: 1,
                      extraDeviceInfoList: [],
                      phaseInfoVOList: [],
                      reasonType: 17,
                      signalPhaseInfoVOList: [{ paramKey: "Voltage", paramValue: "235.05 v" }],
                      time: "2026-10-25 01:30:13",
                    },
                  ],
                  size: 10,
                  total: 1,
                },
                endTime: "2026-10-25",
                filterItems: [],
                modelTypeCode: 0,
                startTime: "2026-10-25",
              },
            });
          }
          if (url.pathname === "/data-process/station/backup-history") {
            return Response.json({
              code: 0,
              data: {
                backupDetailNum: 1,
                backupHistoryDetailVOIpage: {
                  current: 1,
                  pages: 1,
                  records: [
                    {
                      offGridDuration: 18,
                      offGridTime: "2026-10-25 01:30:13",
                    },
                  ],
                  size: 10,
                  total: 1,
                },
                totalTime: 18,
              },
            });
          }
          if (url.pathname === "/device/owner/station/save-energy-mode/12345") {
            return Response.json({
              code: 0,
              data: {
                offGridEnable: true,
                offGridMode: "0",
                onGridMode: "1",
                stationId: null,
                value: "65535",
              },
            });
          }
          if (url.pathname === "/alarm/history/page") {
            return Response.json({
              code: 0,
              data: { current: 1, pages: 0, records: [], size: 10, total: 0 },
            });
          }
          if (url.pathname === "/data-process/sigen/station/statistics/v1/energy") {
            return Response.json({
              code: 0,
              data: {
                chartData: {
                  dataSeries: [
                    {
                      id: "GRID",
                      points: [{ time: "20261025 01:30", value: 1 }],
                    },
                  ],
                  unit: "kW",
                },
                sankeyData: { links: [] },
                stationCards: [],
              },
            });
          }
          if (url.pathname === "/data-process/sigen/station/ai/all/prediction/v1") {
            return Response.json({
              code: 0,
              data: {
                chartData: { dataSeries: [], unit: "" },
                estimatedDate: "",
                status: 0,
              },
            });
          }
          throw new Error("Unexpected provider request");
        },
        port: 0,
        ratelimits: {
          SIGEN_OWNER_LIMIT: {
            namespace_id: "12345",

            simple: { limit: requestLimit, period: 60 },
          },
        },
        resourcePersistencePath: dataPath,
      }),
    );
  let runtime = makeRuntime();
  const client = new Client({ name: "sigen-runtime-check", version: "1" });
  try {
    const limited = makeRuntime(false, 30, path.join(persistence, "rate-limit"));
    try {
      const url = new URL("/openapi.json", await limited.ready);
      const limitWindowMs = 60_000;
      await vi.waitUntil(() => limitWindowMs - (Date.now() % limitWindowMs) >= 10_000, {
        interval: 100,
        timeout: 12_000,
      });
      const windowStart = Math.floor(Date.now() / limitWindowMs);
      await Effect.runPromise(
        Effect.forEach(
          Array.from({ length: 31 }, (_, count) => count),
          (count) =>
            Effect.promise(async () => {
              const response = await fetch(url, { headers: { authorization: `Bearer ${owner}` } });
              expect(response.status).toBe(count < 30 ? 200 : 429);
              if (count === 30) {
                expect(response.headers.get("retry-after")).toBe("60");
              }
              await response.arrayBuffer();
            }),
          { concurrency: 1, discard: true },
        ),
      );
      expect(Math.floor(Date.now() / limitWindowMs)).toBe(windowStart);
      expect(lastProviderTrafficAt).toBe(0);
    } finally {
      await limited.dispose();
    }
    const url = new URL("/mcp", await runtime.ready);
    const anonymous = await fetch(url, { method: "POST" });
    expect(anonymous.status).toBe(401);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${owner}` } },
    });

    await client.connect(transport);
    const listed = await client.listTools();
    expect(listed.tools).toHaveLength(57);
    const initial = await client.callTool({
      arguments: {},
      name: "connection_status",
    });
    expect(initial.structuredContent).toMatchObject({
      controls: "disabled_pending_acceptance",
      enabledOperations: [],
      state: "disconnected",
    });
    const enroll = async (username: string) =>
      await fetch(new URL("/admin/session", url), {
        body: JSON.stringify({
          password: "fixture-password",
          stationId: "12345",
          username,
        }),
        headers: {
          authorization: `Bearer ${operator}`,
          "content-type": "application/json",
        },
        method: "POST",
      });
    const rejected = await enroll("rejected@example.invalid");
    expect(rejected.status).toBe(403);
    expect(await rejected.json()).toEqual({
      error: "PermissionDenied",
      upstreamHttpStatus: 403,
    });
    const enrolled = await enroll("fixture@example.invalid");
    expect(enrolled.status).toBe(200);
    await observedRenewals.promise;
    expect(renewals).toBe(3);
    const station = await client.callTool({
      arguments: { stationId: "12345" },
      name: "get_station",
    });
    expect(station.structuredContent).toMatchObject({
      name: "Fixture station",
    });
    const solar = await client.callTool({
      arguments: { stationId: "12345" },
      name: "get_solar_settings",
    });
    expect(solar.structuredContent).toMatchObject({
      powerLimit: { kind: "unlimited" },
    });
    const capabilities = await client.callTool({
      arguments: { stationId: "12345" },
      name: "get_energy_capabilities",
    });
    expect(capabilities.structuredContent).toMatchObject({
      emsUpgradeSupported: true,
      providerFeatures: {
        hasBatteryAutomation: false,
        hasBatterySetting: true,
        hasEVACSetting: false,
      },
    });
    const priority = await client.callTool({
      arguments: { stationId: "12345" },
      name: "get_battery_discharge_priority",
    });
    expect(priority.structuredContent).toMatchObject({
      providerSources: ["pv", "grid"],
    });
    const events = await client.callTool({
      arguments: {
        endDate: "2026-10-25",
        page: 1,
        startDate: "2026-10-25",
        stationId: "12345",
      },
      name: "list_backup_events",
    });
    expect(events.structuredContent).toMatchObject({
      records: [
        {
          measurements: [{ label: "Voltage", value: "235.05 v" }],
          providerReasonType: 17,
          utcCandidates: [1_792_888_213_000, 1_792_891_813_000],
        },
      ],
      total: 1,
    });
    const backup = await client.callTool({
      arguments: { page: 1, pageSize: 10, stationId: "12345" },
      name: "get_backup_history",
    });
    expect(backup.structuredContent).toMatchObject({
      pageDurationSeconds: 18,
      records: [
        {
          offGridLocalTime: "2026-10-25T01:30:13",
          offGridUtcCandidates: [1_792_888_213_000, 1_792_891_813_000],
        },
      ],
    });
    const saving = await client.callTool({
      arguments: { stationId: "12345" },
      name: "get_energy_saving_settings",
    });
    expect(saving.structuredContent).toMatchObject({
      offGridEnabled: true,
      providerOffGridMode: "0",
      providerOnGridMode: "1",
      providerValue: "65535",
    });
    const history = await client.callTool({
      arguments: { date: "2026-10-25", period: "day", stationId: "12345" },
      name: "get_energy_history",
    });
    expect(history.structuredContent).toMatchObject({
      series: [
        {
          samples: [
            {
              utcCandidates: [1_792_888_200_000, 1_792_891_800_000],
              value: 1000,
            },
          ],
          unit: "W",
        },
      ],
      timezone: "Europe/London",
    });
    const alarms = await client.callTool({
      arguments: {
        endAt: 1_792_972_799_000,
        page: 1,
        pageSize: 10,
        startAt: 1_792_886_400_000,
        state: "history",
        stationId: "12345",
      },
      name: "list_alarms",
    });
    expect(alarms.structuredContent).toMatchObject({
      records: [],
      state: "history",
      total: 0,
    });
    const forecast = await client.callTool({
      arguments: { date: "2026-10-25", period: "day", stationId: "12345" },
      name: "get_forecast",
    });
    expect(forecast.structuredContent).toMatchObject({
      availability: "no_data",
      series: [],
    });
    const commandId = "44444444-4444-4444-8444-444444444444";
    const preparedResult = await client.callTool({
      arguments: {
        change: {
          limit: { kind: "limited", watts: 2000 },
          operation: "set_solar_power_limit",
        },
        commandId,
        stationId: "12345",
      },
      name: "prepare_command",
    });
    const prepared = Schema.decodeUnknownSync(Command)(preparedResult.structuredContent);
    expect(prepared.phase.status).toBe("prepared");
    const approval = await client.callTool({
      arguments: {
        change: prepared.review.change,
        commandId,
        current: prepared.review.current,
        mode: "always",
        reviewFingerprint: prepared.review.reviewFingerprint,
        stationId: "12345",
      },
      name: "approve_command",
    });
    expect(approval.structuredContent).toMatchObject({
      phase: { approval: { kind: "grant" }, status: "approved" },
    });
    const disabled = await client.callTool({
      arguments: { commandId, stationId: "12345" },
      name: "execute_command",
    });
    expect(disabled.isError).toBe(true);
    expect(disabled.content).toMatchObject([{ text: "UnsupportedCapability" }]);
    await client.close();
    await runtime.dispose();
    runtime = makeRuntime(true);
    const postCommand = async (name: string, input: object) => {
      const response = await fetch(new URL(`/v1/${name}`, await runtime.ready), {
        body: JSON.stringify(input),
        headers: {
          authorization: `Bearer ${owner}`,
          "content-type": "application/json",
        },
        method: "POST",
      });
      const body: unknown = await response.json();
      return { body, status: response.status };
    };

    const restored = await postCommand("connection_status", {});
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({
      controls: "enabled",
      enabledOperations: ["set_solar_power_limit"],
      state: "connected",
      successfulRenewals: 3,
    });
    const commandIdentity = { commandId, stationId: "12345" };
    const restoredCommand = await postCommand("get_command", commandIdentity);
    expect(restoredCommand.status).toBe(200);
    expect(restoredCommand.body).toMatchObject({
      phase: { approval: { kind: "grant" }, status: "approved" },
    });
    const budgetWindowClosesAt = lastProviderTrafficAt + 60_000;
    expect(lastProviderTrafficAt).toBeGreaterThan(0);
    await vi.waitUntil(() => Date.now() > budgetWindowClosesAt, {
      interval: 250,
      timeout: 65_000,
    });
    const readiness = await postCommand("get_station", {
      stationId: "12345",
    });
    expect(readiness.status).toBe(200);
    const executed = await postCommand("execute_command", commandIdentity);
    expect(executed.body).toMatchObject({ phase: { status: "verified" } });
    const repeated = await postCommand("execute_command", commandIdentity);
    expect(repeated.body).toMatchObject({ phase: { status: "verified" } });
    expect(physicalWrites).toBe(1);
    const nextId = "33333333-3333-4333-8333-333333333333";
    const nextResult = await postCommand("prepare_command", {
      change: {
        limit: { kind: "limited", watts: 1500 },
        operation: "set_solar_power_limit",
      },
      commandId: nextId,
      stationId: "12345",
    });
    const next = Schema.decodeUnknownSync(Command)(nextResult.body);
    if (next.phase.status !== "approved" || next.phase.approval.kind !== "grant") {
      throw new Error("Expected persistent grant");
    }
    await postCommand("revoke_approval_grant", {
      grantId: next.phase.approval.grantId,
      stationId: "12345",
    });
    expect(
      await postCommand("execute_command", {
        commandId: nextId,
        stationId: "12345",
      }),
    ).toMatchObject({ body: { error: "ApprovalRequired" }, status: 409 });
    expect(physicalWrites).toBe(1);
    await postCommand("approve_command", {
      change: next.review.change,
      commandId: nextId,
      current: next.review.current,
      mode: "once",
      reviewFingerprint: next.review.reviewFingerprint,
      stationId: "12345",
    });
    const onceExecuted = await postCommand("execute_command", {
      commandId: nextId,
      stationId: "12345",
    });
    expect(onceExecuted.body).toMatchObject({
      phase: { status: "verified" },
    });
    expect(physicalWrites).toBe(2);
    const permissions = await postCommand("list_approval_grants", {
      stationId: "12345",
    });
    expect(permissions.body).toEqual({ grants: [] });
    const report = await fetch(new URL("/admin/session", await runtime.ready), {
      headers: { authorization: `Bearer ${operator}` },
    });
    expect(report.status).toBe(200);
    const evidence = Schema.decodeUnknownSync(SessionReport)(await report.json());
    expect(evidence).toMatchObject({
      renewals: Array.from({ length: 3 }, () => ({
        trigger: "alarm",
        verification: {
          energyFlowFailure: null,
          stationFailure: null,
        },
      })),
    });
    for (const renewal of evidence.renewals) {
      expect(renewal.verification?.completedAt).toBeTypeOf("number");
    }
  } finally {
    try {
      await client.close();
    } finally {
      try {
        await runtime.dispose();
      } finally {
        await rm(persistence, { force: true, recursive: true });
      }
    }
  }
});

import { createHash } from "node:crypto";

import { SerialNumber, StationId, failure } from "@personal/sigen";
import { Command } from "@personal/sigen/controls";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Redacted, Schema } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { expandedResponses } from "@personal/sigen/test-fixtures/expanded";
import { makeChargingClient } from "@personal/sigen/charging-client";
import { makeConsumptionClient } from "@personal/sigen/consumption-client";
import { makeEnergyProfileClient } from "@personal/sigen/energy-profile-client";
import { makeLoadSettingsClient } from "@personal/sigen/load-settings-client";
import { makeLoadsClient } from "@personal/sigen/loads-client";
import { makePreheatingClient } from "@personal/sigen/preheating-client";
import { makeStationsClient } from "@personal/sigen/stations-client";
import { makeThirdPartyClient } from "@personal/sigen/third-party-client";
import { operations } from "./contracts.js";
import { makeHttpHandler, readJson } from "./http.js";
import type { HttpOptions } from "./http.js";

const owner = "a".repeat(64);
const operator = "b".repeat(64);
const hash = (value: string) => Redacted.make(createHash("sha256").update(value).digest("hex"));
const id = Schema.decodeUnknownSync(StationId)("12345");
const serialNumber = Schema.decodeUnknownSync(SerialNumber)("AIO-1");
const command = Schema.decodeUnknownSync(Command)({
  phase: { status: "prepared" },
  review: {
    change: {
      limit: { kind: "limited", watts: 2000 },
      operation: "set_solar_power_limit",
    },
    commandId: "66666666-6666-4666-8666-666666666666",
    current: {
      kind: "solar",
      settings: {
        fetchedAt: 1,
        powerLimit: { kind: "unlimited" },
        stationId: id,
      },
    },
    expiresAt: 300_001,
    preparedAt: 1,
    reviewFingerprint: "a".repeat(64),
    stationId: id,
  },
});
const tax = {
  taxSettings: { enableNegativePriceTax: false, fixedTaxRate: 0, taxMode: 0 },
};
const status = {
  accessTokenExpiresAt: 123_456,
  controls: "disabled_pending_acceptance" as const,
  enabledOperations: [],
  state: "connected" as const,
  stationId: id,
  successfulRenewals: 2,
};
const remainingRead = (path: string) =>
  Effect.succeed(expandedResponses[new URL(path, "https://fixture.invalid").pathname]);
const remainingClient = {
  ...makeChargingClient(remainingRead),
  ...makeLoadSettingsClient(remainingRead),
  ...makeConsumptionClient(remainingRead),
  ...makeEnergyProfileClient(remainingRead),
  ...makeLoadsClient(remainingRead),
  ...makeThirdPartyClient(remainingRead),
  ...makeStationsClient(remainingRead),
  ...makePreheatingClient(remainingRead),
};
const fixtureRead =
  <I, A extends { readonly fetchedAt: number }, E>(
    read: (input: I, token: Redacted.Redacted) => Effect.Effect<A, E>,
  ) =>
  (input: I) =>
    read(input, Redacted.make("fixture")).pipe(
      Effect.map((value) => ({ ...value, fetchedAt: 123 })),
    );
const options: HttpOptions = {
  capabilities: {
    acChargerCurrent: fixtureRead(remainingClient.acChargerCurrent),
    acChargerSettings: fixtureRead(remainingClient.acChargerSettings),
    aioDevices: (stationId) => Effect.succeed({ fetchedAt: 123, serialNumbers: [], stationId }),
    aioPowerStatus: (input) =>
      Effect.succeed({
        ...input,
        fetchedAt: 123,
        onOffState: false,
        powerOn: true,
      }),
    alarms: (input) =>
      Effect.succeed({
        fetchedAt: 123,
        page: input.page,
        pageSize: input.pageSize,
        pages: 0,
        records: [],
        state: input.state,
        stationId: input.stationId,
        total: 0,
      }),
    approvalGrants: () => Effect.succeed({ grants: [] }),
    approveCommand: () => Effect.succeed(command),
    automationSettings: (stationId) =>
      Effect.succeed({
        batteryEnabled: false,
        batteryGroups: [],
        fetchedAt: 123,
        gridEnabled: false,
        gridGroups: [],
        profileName: "Fixture",
        providerActiveStatus: 0,
        providerProfileId: null,
        stationId,
        timezone: "Europe/London",
      }),
    backupEvents: (input) =>
      Effect.succeed({
        ...input,
        fetchedAt: 123,
        pageSize: 10,
        pages: 0,
        providerModelType: 0,
        records: [],
        timezone: "Europe/London",
        total: 0,
      }),
    backupHistory: (input) =>
      Effect.succeed({
        ...input,
        fetchedAt: 123,
        pageDurationSeconds: 0,
        pages: 0,
        records: [],
        reportedEventCount: 0,
        timezone: "Europe/London",
        total: 0,
      }),
    batteryDischargePriority: (stationId) =>
      Effect.succeed({
        fetchedAt: 123,
        providerSources: ["pv", "grid"],
        stationId,
      }),
    batterySettings: (stationId) =>
      Effect.succeed({
        backupReservePercent: 20,
        backupSocPercent: 20,
        chargeLimit: { kind: "unlimited" },
        chargeSocPercent: 100,
        dischargeLimit: { kind: "unlimited" },
        dischargeSocPercent: 20,
        export: {
          effectiveEnabled: false,
          installerEnabled: null,
          ownerEnabled: null,
        },
        fetchedAt: 123,
        ja12SocPercent: 0,
        peakShavingSocPercent: null,
        providerOperationMode: 1,
        stationId,
      }),
    chargerSchedules: fixtureRead(remainingClient.chargerSchedules),
    chargerStatus: fixtureRead(remainingClient.chargerStatus),
    chargers: fixtureRead(remainingClient.chargers),
    dcChargerSettings: fixtureRead(remainingClient.dcChargerSettings),
    deviceInfo: (input) =>
      Effect.succeed({
        ...input,
        fetchedAt: 123,
        freshness: "unknown",
        parameters: [],
        providerDeviceType: 2,
        providerRunStatus: 1,
        providerTimestamp: null,
        softwareVersion: "1",
        staticParameters: [],
      }),
    deviceValues: (input) =>
      Effect.succeed({
        aioSerialNumber: input.serialNumber,
        fetchedAt: 123,
        readings: [],
        stationId: input.stationId,
      }),
    energyCapabilities: (stationId) =>
      Effect.succeed({
        batterySourceOptions: ["pv", "grid"],
        emsUpgradeSupported: true,
        fetchedAt: 123,
        gridSourceOptions: ["pv", "battery"],
        providerFeatures: {
          hasBackupSetting: true,
          hasBatteryAutomation: false,
          hasBatteryPriority: false,
          hasBatterySetting: true,
          hasEVACSetting: false,
          hasEVDCSetting: false,
          hasGridAutomation: false,
          hasGridPriority: false,
          hasPVPriority: true,
          isIndustry: false,
          support: true,
          supportFreePowerOptimization: false,
          supportZeroFeedInControl: false,
        },
        stationId,
      }),
    energyFlow: (stationId) =>
      Effect.succeed({
        batteryPowerConvention: "positive_charge_negative_discharge",
        batteryPowerW: -200,
        batterySocPercent: 61.5,
        fetchedAt: 123,
        freshness: "unknown",
        gridPowerConvention: "provider_sign_unverified",
        gridPowerW: 0,
        loadPowerW: 600,
        onGrid: true,
        providerStatus: 1,
        providerTimestamp: null,
        solarPowerW: 400,
        stationId,
      }),
    energyHistory: (input) =>
      Effect.succeed({
        endDate: input.date,
        fetchedAt: 123,
        flows: [],
        period: input.period,
        providerSignConvention: "provider_series",
        series: [],
        startDate: input.date,
        stationId: input.stationId,
        timezone: "Europe/London",
        totals: [],
      }),
    energyProfile: fixtureRead(remainingClient.energyProfile),
    energySavingSettings: (stationId) =>
      Effect.succeed({
        fetchedAt: 123,
        offGridEnabled: true,
        providerOffGridMode: "0",
        providerOnGridMode: "1",
        providerValue: "65535",
        stationId,
      }),
    executeCommand: () => Effect.succeed(command),
    forecast: (input) =>
      Effect.succeed({
        availability: "no_data",
        endDate: input.date,
        estimatedDate: "",
        fetchedAt: 123,
        period: input.period,
        providerStatus: 0,
        series: [],
        startDate: input.date,
        stationId: input.stationId,
        timezone: "Europe/London",
      }),
    gateway: (stationId) =>
      Effect.succeed({
        fetchedAt: 123,
        generator: [],
        grid: [],
        inverter: [],
        model: "Fixture gateway",
        providerCommunicationStatus: 2,
        serialNumber,
        softwareVersion: "1",
        stationId,
      }),
    getCommand: () => Effect.succeed(command),
    gridDevices: (stationId) => Effect.succeed({ devices: [], fetchedAt: 123, stationId }),
    gridSettings: (stationId) =>
      Effect.succeed({
        connectionCurrent: {
          effectiveAmps: null,
          enabled: false,
          installerAmps: null,
          ownerAmps: null,
        },
        exportPower: {
          effective: { kind: "unset" },
          enabled: false,
          installer: { kind: "unset" },
          owner: { kind: "unset" },
        },
        fetchedAt: 123,
        importPower: {
          effective: { kind: "unset" },
          enabled: false,
          installer: { kind: "unset" },
          owner: { kind: "unset" },
        },
        stationId,
      }),
    health: Effect.succeed(status),
    loadCapabilities: fixtureRead(remainingClient.loadCapabilities),
    manualOverride: (stationId) =>
      Effect.succeed({
        batteryPowerW: 0,
        batterySocPercent: 20,
        enabled: false,
        fetchedAt: 123,
        providerEndTime: null,
        providerMode: null,
        stationId,
      }),
    operatingMode: (stationId) =>
      Effect.succeed({
        fetchedAt: 123,
        profileId: -1,
        providerMode: 999,
        stationId,
      }),
    operatingModes: (stationId) =>
      Effect.succeed({
        customProfiles: [],
        fetchedAt: 123,
        modes: [{ label: "Sigen AI", providerMode: "1" }],
        stationId,
      }),
    peakShavingSchedule: (stationId) =>
      Effect.succeed({
        fetchedAt: 123,
        providerControlMode: 0,
        reserveSocPercent: 0,
        slots: [],
        stationId,
        timezone: "Europe/London",
      }),
    predictionPlan: () =>
      Effect.succeed({
        currencySymbol: "€",
        fetchedAt: 1,
        providerNowLocal: "2026-10-26 12:00",
        series: [],
        stationId: id,
        timezone: "Europe/London",
      }),
    preheatingSettings: fixtureRead(remainingClient.preheatingSettings),
    prepareCommand: () => Effect.succeed(command),
    profileTemplates: fixtureRead(remainingClient.profileTemplates),
    revokeApproval: () => Effect.succeed({ grants: [] }),
    smartLoad: fixtureRead(remainingClient.smartLoad),
    smartLoadConsumption: fixtureRead(remainingClient.smartLoadConsumption),
    smartLoadControlSettings: fixtureRead(remainingClient.smartLoadControlSettings),
    smartLoads: fixtureRead(remainingClient.smartLoads),
    solarPriority: fixtureRead(remainingClient.solarPriority),
    solarSettings: (stationId) =>
      Effect.succeed({
        fetchedAt: 123,
        powerLimit: { kind: "unlimited" },
        stationId,
      }),
    station: (stationId) =>
      Effect.succeed({
        batteryCapacityKwh: 12.3,
        capabilities: {
          acCharger: "unavailable",
          dcCharger: "unavailable",
          gateway: "available",
          solar: "available",
        },
        fetchedAt: 123,
        name: "Fixture station",
        onGrid: true,
        providerStatus: 1,
        solarCapacityKw: 4.6,
        stationId,
        timezone: "Europe/London",
      }),
    stationCapabilities: fixtureRead(remainingClient.stationCapabilities),
    stationConsumption: fixtureRead(remainingClient.stationConsumption),
    stationIncome: (input) =>
      Effect.succeed({
        ...input,
        currencySymbol: "€",
        fetchedAt: 123,
        providerAverage: 0,
        providerMaximum: 0,
        providerMinimum: 0,
        providerTotal: 0,
        samples: [],
        timezone: "Europe/London",
      }),
    stationStatus: (stationId) =>
      Effect.succeed({
        devices: [],
        fetchedAt: 123,
        onGrid: true,
        providerNetworkType: 1,
        providerStatus: 1,
        stationId,
      }),
    stations: fixtureRead(remainingClient.stations),
    systemCards: fixtureRead(remainingClient.systemCards),
    tariffs: () =>
      Effect.succeed({
        buy: tax,
        currencySymbol: "€",
        fetchedAt: 1,
        priceModel: {
          buyCoefficient: 1,
          buyCost: 0,
          buyTaxAndFee: tax,
          sellCoefficient: 1,
          sellCost: 0,
          sellTaxAndFee: tax,
        },
        providerFeeUnits: "unverified",
        sell: tax,
        stationId: id,
      }),
    thirdPartyDevices: fixtureRead(remainingClient.thirdPartyDevices),
    timeOfUseSettings: (stationId) =>
      Effect.succeed({
        configuration: { currType: 0 },
        fetchedAt: 123,
        powerUnit: "kW",
        slots: [],
        socUnit: "percent",
        stationId,
        timezone: "Europe/London",
      }),
    topology: (stationId) =>
      Effect.succeed({
        devices: [],
        fetchedAt: 123,
        providerStationStatus: 1,
        stationId,
      }),
  },
  disconnect: Effect.void,
  enroll: () => Effect.succeed(status),
  operatorHash: hash(operator),
  ownerHash: hash(owner),
  rateLimit: Effect.succeed(true),
  report: Effect.succeed({ health: status, renewals: [] }),
};
const run = async <A, E>(program: Effect.Effect<A, E>) =>
  await Effect.runPromise(program.pipe(Effect.scoped));
const request = (path: string, bearer = owner, body: object = {}, method = "POST") => {
  const init: RequestInit = {
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
    },
    method,
  };
  if (method !== "GET") {
    init.body = JSON.stringify(body);
  }
  return new Request(`https://sigen.test${path}`, init);
};

describe("authenticated HTTP and MCP parity", () => {
  it("rejects malformed UTF-8 before enrollment and preserves international text", async () => {
    const input = { password: "密碼", stationId: id, username: "Åsa" };
    const calls: unknown[] = [];
    const handler = makeHttpHandler({
      ...options,
      enroll: (credentials) => {
        calls.push(Redacted.value(credentials));
        return Effect.succeed(status);
      },
    });
    const body = new TextEncoder().encode(JSON.stringify(input));
    body[body.indexOf(0xc3)] = 0xff;
    const rejected = await run(
      handler(
        new Request(request("/admin/session", operator), {
          body,
          method: "POST",
        }),
      ),
    );
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "InvalidInput" });
    expect(calls).toEqual([]);
    const accepted = await run(handler(request("/admin/session", operator, input)));
    expect(accepted.status).toBe(200);
    expect(calls).toEqual([input]);
  });

  it("copies each consumed chunk before a streaming producer reuses its buffer", async () => {
    const buffer = new Uint8Array(1);
    const input = new TextEncoder().encode('[1,2,"€"]');
    let index = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const byte = input[index];
          if (byte === undefined) {
            controller.close();
            return;
          }
          buffer[0] = byte;
          controller.enqueue(buffer);
          index += 1;
        },
      },
      { highWaterMark: 0 },
    );
    expect(await run(readJson(new Response(stream)))).toEqual([1, 2, "€"]);
  });

  it.each(["request", "response"])(
    "rejects invalid %s streams with a typed failure",
    async (kind) => {
      const broken = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("aborted"));
        },
      });
      await Promise.all(
        [null, "{", "{}".padEnd(65_537), broken].map(async (body) => {
          const init: RequestInit & { duplex: "half" } = {
            body,
            duplex: "half",
            method: "POST",
          };
          const input =
            kind === "request" ? new Request("https://sigen.test", init) : new Response(body);
          const error = await run(readJson(input).pipe(Effect.flip));
          expect(error.reason).toBe("InvalidInput");
        }),
      );
    },
  );

  it("joins request cleanup when the HTTP caller disconnects", async () => {
    const controller = new AbortController();
    let released = false;
    const handler = makeHttpHandler({
      ...options,
      capabilities: {
        ...options.capabilities,
        health: Effect.acquireUseRelease(
          Effect.sync(() => {
            controller.abort();
          }),
          () => Effect.never,
          () =>
            Effect.sync(() => {
              released = true;
            }),
        ),
      },
    });
    const input = new Request(request("/v1/connection_status"), {
      signal: controller.signal,
    });
    await expect(run(handler(input))).rejects.toBeDefined();
    expect(released).toBe(true);
  });

  it("joins asynchronous MCP tool cleanup before ending an aborted request", async () => {
    const controller = new AbortController();
    let released = false;
    const handler = makeHttpHandler({
      ...options,
      capabilities: {
        ...options.capabilities,
        health: Effect.acquireUseRelease(
          Effect.sync(() => {
            controller.abort();
          }),
          () => Effect.never,
          () =>
            Effect.sleep("30 millis").pipe(
              Effect.andThen(
                Effect.sync(() => {
                  released = true;
                }),
              ),
            ),
        ),
      },
    });
    const input = new Request(
      request("/mcp", owner, {
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: {}, name: "connection_status" },
      }),
      { signal: controller.signal },
    );
    input.headers.set("accept", "application/json, text/event-stream");
    await expect(run(handler(input))).rejects.toBeDefined();
    expect(released).toBe(true);
  });

  describe("uses identical contracts for all HTTP and actual SDK MCP calls", () => {
    const handler = makeHttpHandler(options);
    const client = new Client({ name: "sigen-verification", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL("https://sigen.test/mcp"), {
      fetch: async (input, init) => await run(handler(new Request(input, init))),
      requestInit: { headers: { authorization: `Bearer ${owner}` } },
    });
    afterAll(async () => {
      await client.close();
    });
    beforeAll(async () => {
      await client.connect(transport);
    });
    it("publishes the same schemas and approval hints over MCP and OpenAPI", async () => {
      const { tools } = await client.listTools();
      const names = tools.map(({ name }) => name);
      expect(names).toEqual(operations.map((op) => op.name));
      expect(new Set(names).size).toBe(57);
      const mutators = [
        "prepare_command",
        "approve_command",
        "execute_command",
        "revoke_approval_grant",
      ];
      expect(
        tools
          .filter(({ annotations }) => annotations?.readOnlyHint === false)
          .map(({ name }) => name),
      ).toEqual(mutators);
      const response = await run(handler(request("/openapi.json", owner, {}, "GET")));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      expect(text).not.toContain("password");
      expect(text).not.toContain("/admin/session");
      const jsonBody = Schema.Struct({
        content: Schema.Struct({
          "application/json": Schema.Struct({
            schema: Schema.Record(Schema.String, Schema.Unknown),
          }),
        }),
      });
      const endpoint = Schema.Struct({
        post: Schema.Struct({
          operationId: Schema.String,
          requestBody: jsonBody,
          responses: Schema.Struct({ "200": jsonBody }),
        }),
      });
      const { paths } = Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ paths: Schema.Record(Schema.String, endpoint) })),
      )(text);
      expect(Object.keys(paths).toSorted()).toEqual(names.map((name) => `/v1/${name}`).toSorted());
      for (const { annotations, inputSchema, outputSchema, name } of tools) {
        expect(annotations?.readOnlyHint).toBe(!mutators.includes(name));
        const post = paths[`/v1/${name}`]?.post;
        expect(post?.operationId).toBe(name);
        expect(inputSchema).toEqual({
          type: "object",
          ...post?.requestBody.content["application/json"].schema,
        });
        expect(outputSchema).toEqual({
          type: "object",
          ...post?.responses["200"].content["application/json"].schema,
        });
      }
    });
    it.each(operations)("$name", async (op) => {
      const inputForOperation = () => {
        if (op.name === "get_energy_profile") {
          return { stationId: id, target: { kind: "current" } };
        }
        if (["get_smart_load", "get_smart_load_control_settings"].includes(op.name)) {
          return { loadPath: 1, stationId: id };
        }
        if (
          [
            "get_charger_status",
            "get_ac_charger_settings",
            "get_charger_schedules",
            "get_ac_charger_current",
            "get_dc_charger_settings",
          ].includes(op.name)
        ) {
          const dc = op.name === "get_dc_charger_settings";
          return {
            kind: dc ? "dc" : "ac",
            serialNumber: dc ? "DC-1" : "AC-1",
            stationId: id,
          };
        }
        if (op.name === "get_smart_load_consumption") {
          return {
            date: "2026-10-25",
            loadPath: 1,
            period: "day",
            stationId: id,
          };
        }
        if (op.name === "prepare_command") {
          return {
            change: command.review.change,
            commandId: command.review.commandId,
            stationId: id,
          };
        }
        if (op.name === "approve_command") {
          return {
            change: command.review.change,
            commandId: command.review.commandId,
            current: command.review.current,
            mode: "once",
            reviewFingerprint: command.review.reviewFingerprint,
            stationId: id,
          };
        }
        if (["get_command", "execute_command"].includes(op.name)) {
          return { commandId: command.review.commandId, stationId: id };
        }
        if (op.name === "revoke_approval_grant") {
          return { grantId: command.review.commandId, stationId: id };
        }
        if (op.name === "connection_status") {
          return {};
        }
        if (["get_energy_history", "get_forecast", "get_station_consumption"].includes(op.name)) {
          return { date: "2026-10-25", period: "day", stationId: id };
        }
        if (op.name === "get_station_income") {
          return { date: "2026-10-25", stationId: id };
        }
        if (op.name === "list_backup_events") {
          return {
            endDate: "2026-10-31",
            page: 1,
            startDate: "2026-10-01",
            stationId: id,
          };
        }
        if (op.name === "get_backup_history") {
          return { page: 1, pageSize: 10, stationId: id };
        }
        if (op.name === "list_alarms") {
          return { page: 1, pageSize: 10, state: "active", stationId: id };
        }
        if (["get_device_info", "get_device_values", "get_aio_power_status"].includes(op.name)) {
          return { serialNumber, stationId: id };
        }
        return { stationId: id };
      };
      const input = inputForOperation();
      const http = await run(handler(request(`/v1/${op.name}`, owner, input)));
      const mcp = await client.callTool({ arguments: input, name: op.name });
      expect(http.status).toBe(200);
      expect(mcp.structuredContent).toEqual(await http.json());
      expect(mcp.isError).not.toBe(true);
    });
  });

  it("authenticates before discovery or enrollment and separates owner from operator", async () => {
    const handler = makeHttpHandler(options);
    await Promise.all(
      (
        [
          ["/mcp", "POST"],
          ["/openapi.json", "POST"],
          ["/openapi.json", "GET"],
          ["/v1/connection_status", "POST"],
        ] as const
      ).map(async ([path, method]) => {
        const invalid = await run(handler(request(path, "c".repeat(64), {}, method)));
        const wrongRole = await run(handler(request(path, operator, {}, method)));
        expect(invalid.status).toBe(401);
        expect(wrongRole.status).toBe(401);
      }),
    );
    const ownerAdmin = await run(handler(request("/admin/session", owner, {}, "GET")));
    const operatorAdmin = await run(handler(request("/admin/session", operator, {}, "GET")));
    expect(ownerAdmin.status).toBe(401);
    expect(operatorAdmin.status).toBe(200);
  });

  it.each([
    [65_536, 200],
    [65_537, 400],
  ])("checks the body limit for valid JSON at %i bytes", async (length, expected) => {
    const body = JSON.stringify({ stationId: id }).padEnd(length);
    const response = await run(
      makeHttpHandler(options)(new Request(request("/v1/get_station"), { body, method: "POST" })),
    );
    expect(response.status).toBe(expected);
  });

  it("rejects browser origins and unknown parameters", async () => {
    const handler = makeHttpHandler(options);
    const browserRequest = request("/v1/connection_status");
    browserRequest.headers.set("origin", "https://untrusted.invalid");
    const browserResponse = await run(handler(browserRequest));
    expect(browserResponse.status).toBe(403);
    await Promise.all(
      [{ approved: true, stationId: id }, { stationId: "../admin" }].map(async (input) => {
        const response = await run(handler(request("/v1/get_station", owner, input)));
        expect(response.status).toBe(400);
      }),
    );
  });

  it("retains typed failures and does not expose provider diagnostics", async () => {
    const handler = makeHttpHandler({
      ...options,
      capabilities: {
        ...options.capabilities,
        station: () => Effect.fail(failure("AuthenticationRequired")),
      },
    });
    const response = await run(handler(request("/v1/get_station", owner, { stationId: id })));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "AuthenticationRequired" });
  });

  it("applies admission limits to both transports", async () => {
    const handler = makeHttpHandler({
      ...options,
      rateLimit: Effect.succeed(false),
    });
    await Promise.all(
      ["/mcp", "/v1/get_station"].map(async (path) => {
        const response = await run(handler(request(path)));
        expect(response.status).toBe(429);
      }),
    );
  });
});

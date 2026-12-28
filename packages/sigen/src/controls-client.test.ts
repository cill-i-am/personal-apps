import { Effect, Redacted, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { makeControlsClient } from "./controls-client.js";
import { ControlChange, ControlSnapshot, controlMatches } from "./controls.js";
import { StationId } from "./model.js";

const stationId = Schema.decodeUnknownSync(StationId)("12345");
const token = Redacted.make("synthetic-access");
const fixture = (installerLimit = "1.001") => {
  const writes: {
    method: "PUT" | "POST" | "PATCH" | "DELETE";
    path: string;
    body: Readonly<Record<string, Schema.Json>> | null;
  }[] = [];
  const client = makeControlsClient(
    (path) => {
      if (path.startsWith("/device/energy-profile/grid/limitation/")) {
        return Effect.succeed({
          enable: true,
          maxLimitation: installerLimit,
          maxLimitationInstaller: installerLimit,
          maxLimitationOwner: "",
        });
      }
      if (path === "/device/energy-profile/parallel/off/grid/12345") {
        return Effect.succeed({
          currentLimitation: "32",
          enable: true,
          installerSetLimitation: "32",
          ownerSetLimitation: "",
        });
      }
      return Effect.succeed(
        path.includes("/mode/all/")
          ? {
              defaultWorkingModes: [{ label: "AI", value: "1" }],
              energyProfileItems: [{ name: "Night", profileId: 2 }],
            }
          : { batteryCapacity: 12.3, hasSolar: true, stationId: 12_345 },
      );
    },
    (method, path, body) =>
      Effect.sync(() => {
        writes.push({ body, method, path });
      }),
  );
  return { client, writes };
};
const grid = Schema.decodeUnknownSync(ControlSnapshot)({
  kind: "grid",
  settings: {
    connectionCurrent: {
      effectiveAmps: 32,
      enabled: true,
      installerAmps: 32,
      ownerAmps: null,
    },
    exportPower: {
      effective: { kind: "limited", watts: 5000 },
      enabled: true,
      installer: { kind: "limited", watts: 5000 },
      owner: { kind: "unset" },
    },
    fetchedAt: 1,
    importPower: {
      effective: { kind: "unlimited" },
      enabled: true,
      installer: { kind: "unlimited" },
      owner: { kind: "unset" },
    },
    stationId,
  },
});

describe("typed physical control adapters", () => {
  it.each([
    { operation: "set_operating_mode", profileId: -1, providerMode: 5 },
    { amperes: 32, operation: "set_grid_connection_current" },
    { operation: "stop_manual_override" },
    { durationMinutes: 30, mode: "hold", operation: "start_manual_override" },
    { operation: "set_battery_discharge_priority", sources: ["pv", "grid"] },
    { operation: "set_backup_reserve", reservePercent: 20 },
    { enabled: false, operation: "set_battery_export" },
    {
      charge: { kind: "unlimited" },
      discharge: { kind: "unlimited" },
      operation: "set_battery_power_limits",
    },
    {
      backupSocPercent: 20,
      chargeSocPercent: 100,
      dischargeSocPercent: 10,
      operation: "set_battery_soc_thresholds",
      peakShavingSocPercent: 30,
    },
    { limit: { kind: "unlimited" }, operation: "set_solar_power_limit" },
    { operation: "set_grid_import_limit", watts: 1001 },
    { operation: "set_grid_export_limit", watts: 1001 },
    {
      control: { mode: "disconnect" },
      loadKey: "synthetic-load",
      loadPath: 1,
      operation: "set_smart_load_off_grid_control",
    },
    {
      loadThreshold: { kind: "system_default" },
      offGridMode: "performance",
      onGridMode: "performance",
      operation: "set_energy_saving_settings",
    },
  ])("rejects unsafe station numbers before $operation", async (input) => {
    const change = Schema.decodeUnknownSync(ControlChange)(input);
    const { client, writes } = fixture();
    const dispatch = (id: string) =>
      client.dispatchControl(Schema.decodeUnknownSync(StationId)(id), change, token);
    const rejected = await Effect.runPromise(
      Effect.all(
        ["9007199254740992", "9007199254740993"].map((id) => dispatch(id).pipe(Effect.result)),
      ),
    );
    expect(rejected).toMatchObject([
      { failure: { reason: "InvalidInput" } },
      { failure: { reason: "InvalidInput" } },
    ]);
    expect(writes).toHaveLength(0);
    await Effect.runPromise(dispatch("9007199254740991"));
    expect(writes).toMatchObject([{ body: { stationId: Number.MAX_SAFE_INTEGER } }]);
  });
  it("rejects unsafe numeric targets during validation before provider access", async () => {
    const client = makeControlsClient(
      () => {
        throw new Error("Unexpected read");
      },
      () => {
        throw new Error("Unexpected write");
      },
    );
    expect(
      await Effect.runPromise(
        client
          .validateControl(
            Schema.decodeUnknownSync(StationId)("9007199254740993"),
            { operation: "set_grid_export_limit", watts: 1001 },
            grid,
            token,
          )
          .pipe(Effect.result),
      ),
    ).toMatchObject({ failure: { reason: "InvalidInput" } });
  });
  it.each(["set_grid_import_limit", "set_grid_export_limit"] as const)(
    "admits the exact installer ceiling for %s but no higher",
    async (operation) => {
      const validate = async (limit: string, watts: number) => {
        const { client } = fixture(limit);
        const change = { operation, watts };
        const snapshot = await Effect.runPromise(client.inspectControl(stationId, change, token));
        return await Effect.runPromise(
          client.validateControl(stationId, change, snapshot, token).pipe(Effect.result),
        );
      };
      expect(await validate("1.001", 1000)).toMatchObject({ _tag: "Success" });
      expect(await validate("1.001", 1001)).toMatchObject({ _tag: "Success" });
      expect(await validate("1.0009999999", 1001)).toMatchObject({
        failure: { reason: "InvalidInput" },
      });
      expect(await validate("1.001", 1002)).toMatchObject({
        failure: { reason: "InvalidInput" },
      });
      expect(await validate("", 1001)).toMatchObject({
        failure: { reason: "UnsupportedCapability" },
      });
      expect(await validate("4294967.295", 1002)).toMatchObject({
        _tag: "Success",
      });
    },
  );
  it("rejects coercions, fractional SOC, unknown modes and unit mistakes at the input boundary", () => {
    expect(
      Schema.is(ControlChange)({
        operation: "set_backup_reserve",
        reservePercent: 20,
      }),
    ).toBe(true);
    for (const input of [
      { operation: "set_backup_reserve", reservePercent: 20.5 },
      { operation: "set_backup_reserve", reservePercent: 101 },
      { operation: "set_backup_reserve", reservePercent: "20" },
      { operation: "set_operating_mode", profileId: -1, providerMode: 987 },
      { amperes: 32.01, operation: "set_grid_connection_current" },
      {
        limit: { kind: "limited", watts: -1 },
        operation: "set_solar_power_limit",
      },
    ]) {
      expect(Schema.is(ControlChange)(input)).toBe(false);
    }
  });
  it("maps watts, unlimited and amperes to the pinned private protocol, without changing installer settings", async () => {
    const { client, writes } = fixture();
    await Effect.runPromise(
      client.dispatchControl(stationId, { operation: "set_grid_export_limit", watts: 2500 }, token),
    );
    await Effect.runPromise(
      client.dispatchControl(
        stationId,
        { amperes: 16.1, operation: "set_grid_connection_current" },
        token,
      ),
    );
    await Effect.runPromise(
      client.dispatchControl(
        stationId,
        {
          charge: { kind: "unlimited" },
          discharge: { kind: "limited", watts: 1234 },
          operation: "set_battery_power_limits",
        },
        token,
      ),
    );
    expect(writes).toEqual([
      {
        body: {
          enable: true,
          maxLimitationInstaller: null,
          maxLimitationOwner: "2.5",
          stationId: 12_345,
        },
        method: "PUT",
        path: "/device/energy-profile/grid/limitation/export",
      },
      {
        body: {
          enable: true,
          installerSetLimitation: null,
          ownerSetLimitation: "16.1",
          stationId: 12_345,
        },
        method: "PUT",
        path: "/device/energy-profile/parallel/off/grid",
      },
      {
        body: {
          batteryMaxChargingPower: "4294967.295",
          batteryMaxDischargingPower: "1.234",
          stationId: 12_345,
        },
        method: "PUT",
        path: "/device/energy-profile/battery/limit",
      },
    ]);
  });
  it("enforces installer ceilings and available modes, and verifies effective readback", async () => {
    const { client } = fixture();
    expect(
      await Effect.runPromise(
        client
          .validateControl(
            stationId,
            { operation: "set_grid_export_limit", watts: 5001 },
            grid,
            token,
          )
          .pipe(Effect.result),
      ),
    ).toMatchObject({ failure: { reason: "InvalidInput" } });
    expect(
      await Effect.runPromise(
        client
          .validateControl(
            stationId,
            { amperes: 40, operation: "set_grid_connection_current" },
            grid,
            token,
          )
          .pipe(Effect.result),
      ),
    ).toMatchObject({ failure: { reason: "InvalidInput" } });
    expect(
      await Effect.runPromise(
        client
          .validateControl(
            stationId,
            { operation: "set_operating_mode", profileId: -1, providerMode: 5 },
            Schema.decodeUnknownSync(ControlSnapshot)({
              kind: "mode",
              settings: {
                fetchedAt: 1,
                profileId: -1,
                providerMode: 1,
                stationId,
              },
            }),
            token,
          )
          .pipe(Effect.result),
      ),
    ).toMatchObject({ failure: { reason: "UnsupportedCapability" } });
    expect(controlMatches({ operation: "set_grid_export_limit", watts: 5000 }, grid)).toBe(false);
    if (grid.kind !== "grid") {
      throw new Error("Expected grid fixture");
    }
    const owned = Schema.decodeUnknownSync(ControlSnapshot)({
      ...grid,
      settings: {
        ...grid.settings,
        exportPower: {
          ...grid.settings.exportPower,
          owner: { kind: "limited", watts: 5000 },
        },
      },
    });
    expect(controlMatches({ operation: "set_grid_export_limit", watts: 5000 }, owned)).toBe(true);
    expect(controlMatches({ amperes: 32, operation: "set_grid_connection_current" }, grid)).toBe(
      true,
    );
    expect(
      controlMatches(
        { operation: "set_grid_export_limit", watts: 2500 },
        Schema.decodeUnknownSync(ControlSnapshot)({
          ...grid,
          settings: {
            ...grid.settings,
            exportPower: {
              ...grid.settings.exportPower,
              owner: { kind: "limited", watts: 2500 },
            },
          },
        }),
      ),
    ).toBe(false);
  });
});

import { DateTime, Effect, Redacted, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { expandedResponses } from "./__fixtures__/expanded.js";
import { makeConsumptionClient } from "./consumption-client.js";
import { makeHistoryClient } from "./history-client.js";
import {
  ForecastInput,
  HistoryInput,
  LocalDate,
  historyPeriod,
  localSampleTime,
} from "./history.js";
import { makeLoadSettingsClient } from "./load-settings-client.js";
import { SmartLoadHistoryInput } from "./load-settings.js";

const token = Redacted.make("fixture");
const input = Schema.decodeUnknownSync(HistoryInput)({
  date: "2026-10-25",
  period: "day",
  stationId: "12345",
});
const samples = [
  { time: "20261025 00:00", value: 0 },
  { time: "20261025 01:30", value: null },
  { time: "20261025 02:00", value: -1.25 },
];
const history = {
  chartData: { dataSeries: [{ id: "GRID", points: samples }], unit: "kW" },
  sankeyData: {
    links: [{ sourceId: "FROM_GRID", targetId: "TO_LOAD", value: 2.5 }],
  },
  stationCards: [{ cardKey: "TO_LOAD", value: 2.5 }],
};
const forecast = {
  chartData: {
    dataSeries: [
      { id: "SOC_PREDICT", points: [{ time: "20261025 02:00", value: 45 }] },
      {
        id: "FROM_SOLAR_PREDICT",
        points: [{ time: "20261025 02:00", value: 2 }],
      },
      { id: "FUTURE_UNKNOWN", points: [{ time: "20261025 02:00", value: 3 }] },
    ],
    unit: "kW",
  },
  estimatedDate: "",
  status: 987,
};
const defaultStation = { stationId: 12_345, timeZoneName: "Europe/London" };
type ProviderFixture = Readonly<Record<string, unknown>>;
const fixture = (response: ProviderFixture = history, station: ProviderFixture = defaultStation) =>
  makeHistoryClient((path) =>
    Effect.succeed(path.includes("/owner/station/home") ? station : response),
  );

const read = (path: string) =>
  Effect.succeed(expandedResponses[new URL(path, "https://fixture.invalid").pathname]);

describe("history and forecast dates", () => {
  it.each([
    ["2000-01-01", "1999-12-27", "2000-01-02"],
    ["2000-01-02", "1999-12-27", "2000-01-02"],
    ["2000-01-03", "2000-01-03", "2000-01-09"],
    ["2099-12-27", "2099-12-21", "2099-12-27"],
    ["2099-12-28", "2099-12-28", "2100-01-03"],
    ["2099-12-29", "2099-12-28", "2100-01-03"],
    ["2099-12-30", "2099-12-28", "2100-01-03"],
    ["2099-12-31", "2099-12-28", "2100-01-03"],
  ])("returns a full week for %s across all calendar reads", async (date, startDate, endDate) => {
    const week = Schema.decodeUnknownSync(ForecastInput)({
      ...input,
      date,
      period: "week",
    });
    const load = Schema.decodeUnknownSync(SmartLoadHistoryInput)({
      ...week,
      loadPath: 1,
    });

    const chartData = { dataSeries: [], unit: "kWh" };
    const results = await Effect.runPromise(
      Effect.all([
        fixture({ ...history, chartData }).energyHistory(week, token),
        fixture({ ...forecast, chartData }).forecast(week, token),
        makeConsumptionClient(read).stationConsumption(week, token),
        makeLoadSettingsClient(read).smartLoadConsumption(load, token),
      ]),
    );
    for (const result of results) {
      expect(result).toMatchObject({ startDate, endDate, period: "week" });
    }
  });
  it.each([
    ["day", "20261024 23:59"],
    ["day", "20261026 02:00"],
    ["week", "20261018 23:59"],
    ["week", "20261026 00:01"],
    ["month", "20260930 12:00"],
    ["month", "20261101 12:00"],
    ["year", "20251231 12:00"],
    ["year", "20270101 12:00"],
  ] as const)("rejects out-of-range samples anywhere in a %s chart", async (period, time) => {
    const chartData = {
      dataSeries: [
        ...history.chartData.dataSeries,
        { id: "TO_LOAD", points: [{ time, value: null }] },
      ],
      unit: period === "day" ? "kW" : "kWh",
    };
    expect(
      await Effect.runPromise(
        fixture({ ...history, chartData })
          .energyHistory({ ...input, period }, token)
          .pipe(Effect.result),
      ),
    ).toMatchObject({
      _tag: "Failure",
      failure: { reason: "SchemaMismatch" },
    });
  });
  it.each([
    ["2000-01-01", "19991227 00:00", "1999-12-27T00:00"],
    ["2099-12-31", "21000103 23:59", "2100-01-03T23:59"],
    ["2099-12-31", "21000104 00:00", "2100-01-04T00:00"],
    ["2026-10-25", "20261026 00:00", "2026-10-26T00:00"],
  ])("retains boundary timestamps for the week of %s", async (date, time, localTime) => {
    const week = Schema.decodeUnknownSync(HistoryInput)({
      ...input,
      date,
      period: "week",
    });
    const chartData = {
      dataSeries: [{ id: "GRID", points: [{ time, value: 1 }] }],
      unit: "kWh",
    };
    const result = await Effect.runPromise(
      fixture({ ...history, chartData }).energyHistory(week, token),
    );
    expect(result.series[0]?.samples).toMatchObject([{ localTime, value: 1000 }]);
    const prediction = await Effect.runPromise(
      fixture({ ...forecast, chartData }).forecast(
        Schema.decodeUnknownSync(ForecastInput)(week),
        token,
      ),
    );
    expect(prediction.series[0]?.samples).toMatchObject([{ localTime }]);
  });
  it("represents a valid empty forecast separately from malformed populated units", async () => {
    const empty = {
      chartData: { dataSeries: [], unit: "" },
      estimatedDate: "",
      status: 0,
    };
    const request = Schema.decodeUnknownSync(ForecastInput)(input);
    expect(await Effect.runPromise(fixture(empty).forecast(request, token))).toMatchObject({
      availability: "no_data",
      series: [],
    });
    const invalid = {
      ...forecast,
      chartData: { ...forecast.chartData, unit: "" },
    };
    expect(
      await Effect.runPromise(fixture(invalid).forecast(request, token).pipe(Effect.result)),
    ).toMatchObject({ _tag: "Failure", failure: { reason: "SchemaMismatch" } });
  });
  it("does not assign energy units to unfamiliar history series or cards", async () => {
    const unknown = {
      ...history,
      chartData: {
        ...history.chartData,
        dataSeries: [
          {
            id: "NEW_PERCENT",
            points: [{ time: "20261025 02:00", value: 45 }],
          },
        ],
      },
      stationCards: [{ cardKey: "NEW_CURRENCY", value: 3 }],
    };
    const result = await Effect.runPromise(fixture(unknown).energyHistory(input, token));
    expect(result.series[0]).toMatchObject({
      providerSeries: "NEW_PERCENT",
      providerUnit: "kW",
      samples: [{ value: 45 }],
      unit: "provider_unit_unknown",
    });
    expect(result.totals).toEqual([
      { energyWh: null, providerSeries: "NEW_CURRENCY", providerValue: 3 },
    ]);
  });
  it.each([
    "2026-02-30",
    "2025-02-29",
    "2026-13-01",
    "2026-01-00",
    "20261025",
    "../other",
    "1999-12-27",
    "2100-01-03",
  ])("rejects invalid calendar date %s", (value) => {
    expect(Schema.is(LocalDate)(value)).toBe(false);
  });
  it("uses inclusive calendar boundaries independent of DST and leap days", () => {
    expect(historyPeriod({ ...input, period: "week" })).toEqual({
      dateFlag: 2,
      endDate: "2026-10-25",
      startDate: "2026-10-19",
    });
    expect(
      historyPeriod({
        ...input,
        date: Schema.decodeUnknownSync(LocalDate)("2024-02-29"),
        period: "month",
      }),
    ).toEqual({ dateFlag: 3, endDate: "2024-02-29", startDate: "2024-02-01" });
    expect(historyPeriod({ ...input, period: "year" })).toEqual({
      dateFlag: 4,
      endDate: "2026-12-31",
      startDate: "2026-01-01",
    });
  });
  it("returns both UTC candidates in the repeated Dublin hour and none in the spring gap", () => {
    const zone = DateTime.zoneMakeNamedUnsafe("Europe/London");
    expect(
      localSampleTime("20261025 01:30", zone).utcCandidates.map((value) =>
        new Date(value).toISOString(),
      ),
    ).toEqual(["2026-10-25T00:30:00.000Z", "2026-10-25T01:30:00.000Z"]);
    expect(localSampleTime("20260329 01:30", zone).utcCandidates).toEqual([]);
    expect(
      localSampleTime("20260329 02:30", zone).utcCandidates.map((value) =>
        new Date(value).toISOString(),
      ),
    ).toEqual(["2026-03-29T01:30:00.000Z"]);
  });
  it("preserves missing samples, signs and series IDs while converting kW/kWh", async () => {
    const result = await Effect.runPromise(fixture().energyHistory(input, token));
    expect(result.series[0]).toMatchObject({
      providerSeries: "GRID",
      samples: [{ value: 0 }, { value: null }, { value: -1250 }],
      unit: "W",
    });
    expect(result.series[0]?.samples).toHaveLength(3);
    expect(result.totals).toEqual([
      { energyWh: 2500, providerSeries: "TO_LOAD", providerValue: 2.5 },
    ]);
    expect(result.flows).toEqual([
      {
        energyWh: 2500,
        providerValue: 2.5,
        source: "FROM_GRID",
        target: "TO_LOAD",
      },
    ]);
    const monthly = fixture({
      ...history,
      chartData: { ...history.chartData, unit: "kWh" },
    });
    const monthResult = await Effect.runPromise(
      monthly.energyHistory({ ...input, period: "month" }, token),
    );
    expect(monthResult.series[0]).toMatchObject({
      samples: [{ value: 0 }, { value: null }, { value: -1250 }],
      unit: "Wh",
    });
  });
  it("keeps forecast SOC in percent and unknown series uninterpreted", async () => {
    const result = await Effect.runPromise(
      fixture(forecast).forecast(Schema.decodeUnknownSync(ForecastInput)(input), token),
    );
    expect(result.providerStatus).toBe(987);
    expect(result.series.map((series) => [series.unit, series.samples[0]?.value])).toEqual([
      ["%", 45],
      ["W", 2000],
      ["provider_unit_unknown", 3],
    ]);
  });
  it("preserves overlapping and staggered series across station zones", async () => {
    const shared = "20261025 01:30";
    const response = {
      ...history,
      chartData: {
        unit: "kW",
        dataSeries: [
          { id: "GRID", points: samples },
          {
            id: "TO_LOAD",
            points: [
              { time: "20261025 01:15", value: 1 },
              { time: shared, value: -2 },
              { time: shared, value: null },
            ],
          },
        ],
      },
    };
    const dublin = await Effect.runPromise(fixture(response).energyHistory(input, token));
    const repeated = [Date.parse("2026-10-25T00:30Z"), Date.parse("2026-10-25T01:30Z")];
    const grid = dublin.series[0]?.samples[1];
    const loads = dublin.series[1]?.samples;
    expect(grid).toEqual({
      localTime: "2026-10-25T01:30",
      utcCandidates: repeated,
      value: null,
    });
    expect(loads).toEqual([
      {
        localTime: "2026-10-25T01:15",
        utcCandidates: [Date.parse("2026-10-25T00:15Z"), Date.parse("2026-10-25T01:15Z")],
        value: 1000,
      },
      { localTime: "2026-10-25T01:30", utcCandidates: repeated, value: -2000 },
      { localTime: "2026-10-25T01:30", utcCandidates: repeated, value: null },
    ]);
    expect(grid?.utcCandidates).not.toBe(loads?.[1]?.utcCandidates);
    const utc = await Effect.runPromise(
      fixture(response, {
        ...defaultStation,
        timeZoneName: "UTC",
      }).energyHistory(input, token),
    );
    expect(utc.series[1]?.samples[1]?.utcCandidates).toEqual([Date.parse("2026-10-25T01:30Z")]);
  });
  it("preserves a forecast gap and separate values for shared local times", async () => {
    const response = {
      ...forecast,
      chartData: {
        unit: "kW",
        dataSeries: [
          {
            id: "SOC_PREDICT",
            points: [{ time: "20260329 01:30", value: 40 }],
          },
          {
            id: "FROM_SOLAR_PREDICT",
            points: [{ time: "20260329 01:30", value: 2 }],
          },
        ],
      },
    };
    const result = await Effect.runPromise(
      fixture(response).forecast(
        Schema.decodeUnknownSync(ForecastInput)({
          ...input,
          date: "2026-03-29",
        }),
        token,
      ),
    );
    expect(result.series.map(({ unit, samples: points }) => [unit, points])).toEqual([
      ["%", [{ localTime: "2026-03-29T01:30", utcCandidates: [], value: 40 }]],
      ["W", [{ localTime: "2026-03-29T01:30", utcCandidates: [], value: 2000 }]],
    ]);
  });
  it("accepts an empty single series but rejects invalid later samples", async () => {
    const empty = { id: "GRID", points: [] };
    const response = {
      ...history,
      chartData: { unit: "kW", dataSeries: [empty] },
    };
    const result = await Effect.runPromise(fixture(response).energyHistory(input, token));
    expect(result.series).toEqual([
      { providerSeries: "GRID", providerUnit: "kW", samples: [], unit: "W" },
    ]);
    const invalid = {
      ...history,
      chartData: {
        unit: "kW",
        dataSeries: [
          ...history.chartData.dataSeries,
          {
            id: "TO_LOAD",
            points: [{ time: "20261025 01:30", value: "invalid" }],
          },
        ],
      },
    };
    expect(
      await Effect.runPromise(fixture(invalid).energyHistory(input, token).pipe(Effect.result)),
    ).toMatchObject({ _tag: "Failure", failure: { reason: "SchemaMismatch" } });
  });
  it("rejects unit drift, invalid zones and another station", async () => {
    expect(
      await Effect.runPromise(
        fixture({
          ...history,
          chartData: { ...history.chartData, unit: "kWh" },
        })
          .energyHistory(input, token)
          .pipe(Effect.result),
      ),
    ).toMatchObject({ _tag: "Failure", failure: { reason: "SchemaMismatch" } });
    expect(
      await Effect.runPromise(
        fixture(history, { stationId: 12_345, timeZoneName: "INVALID" })
          .energyHistory(input, token)
          .pipe(Effect.result),
      ),
    ).toMatchObject({ _tag: "Failure", failure: { reason: "SchemaMismatch" } });
    expect(
      await Effect.runPromise(
        fixture(history, { stationId: 54_321, timeZoneName: "Europe/London" })
          .energyHistory(input, token)
          .pipe(Effect.result),
      ),
    ).toMatchObject({
      _tag: "Failure",
      failure: { reason: "PermissionDenied" },
    });
  });
});

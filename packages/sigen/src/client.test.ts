import { createCipheriv } from "node:crypto";
import { format } from "node:util";

import { Clock, Effect, Fiber, Layer, Redacted, Schema } from "effect";
import { FetchHttpClient, HttpClient as HttpService } from "effect/http";
import type { HttpClient } from "effect/http/HttpClient";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";

import { expandedResponses } from "./__fixtures__/expanded.js";
import { flow, providerStation } from "./__fixtures__/provider.js";
import { makeSigenClient, makeSigenClientWithBudget, transformPassword } from "./client.js";
import { ControlChange } from "./controls.js";
import { Enrollment, StationId } from "./model.js";
import { emptyRequestBudget, makeRequestBudget } from "./request-budget.js";

const stationId = Schema.decodeUnknownSync(StationId)("12345");
const token = Redacted.make("synthetic-access-token");
const station = providerStation(777);
const run = async <A, E>(
  program: Effect.Effect<A, E, HttpClient>,
  fetch: (...args: Parameters<typeof globalThis.fetch>) => Response | Promise<Response>,
) =>
  await Effect.runPromise(
    program.pipe(
      Effect.provide(
        FetchHttpClient.layer.pipe(
          Layer.provide(
            Layer.succeed(FetchHttpClient.Fetch, async (...args) => await fetch(...args)),
          ),
        ),
      ),
      Effect.scoped,
    ),
  );

describe("private EU client", () => {
  it("marks an admission timeout as not sent before touching the provider", async () => {
    let sent = 0;
    const result = await run(
      Effect.gen(function* admissionTimeout() {
        const client = yield* makeSigenClientWithBudget({
          beforeRequest: Effect.sleep("60 seconds"),
          rateLimited: () => Effect.void,
        });
        const pending = yield* client.refresh(token).pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust("15 seconds");
        return yield* Fiber.join(pending);
      }).pipe(Effect.provide(TestClock.layer())),
      () => {
        sent += 1;
        return Response.json({});
      },
    );
    expect(result).toMatchObject({
      failure: { reason: "UpstreamUnavailable", requestNotSent: true },
    });
    expect(sent).toBe(0);
  });

  it("does not mark a slow in-flight refresh as safe to resend", async () => {
    let sent = 0;
    const http = HttpService.make(() =>
      Effect.suspend(() => {
        sent += 1;
        return Effect.never;
      }),
    );
    const result = await Effect.runPromise(
      Effect.gen(function* inFlightTimeout() {
        const client = yield* makeSigenClientWithBudget({
          beforeRequest: Effect.void,
          rateLimited: () => Effect.void,
        });
        const pending = yield* client.refresh(token).pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust("15 seconds");
        return yield* Fiber.join(pending);
      }).pipe(
        Effect.provideService(HttpService.HttpClient, http),
        Effect.provide(TestClock.layer()),
        Effect.scoped,
      ),
    );
    expect(result).toMatchObject({
      failure: { reason: "UpstreamUnavailable" },
    });
    expect(result).not.toMatchObject({ failure: { requestNotSent: true } });
    expect(sent).toBe(1);
  });

  it("uses the app password transformation without treating it as storage encryption", async () => {
    const cipher = createCipheriv("aes-128-cbc", "sigensigensigenp", "sigensigensigenp");
    const expected = Buffer.concat([
      cipher.update("fixture-only-password"),
      cipher.final(),
    ]).toString("base64");
    const actual = await Effect.runPromise(
      transformPassword(Redacted.make("fixture-only-password")),
    );
    expect(Redacted.value(actual)).toBe(expected);
    expect(JSON.stringify(actual)).not.toContain(expected);
    expect(format("%s", actual)).toBe("<redacted>");
  });

  it("treats a false schedule acknowledgement as unconfirmed", async () => {
    const change = Schema.decodeUnknownSync(ControlChange)({
      loadKey: "synthetic-load",
      loadPath: 1,
      operation: "set_smart_load_schedule",
      schedule: {
        readyBy: [],
        solar: null,
        timed: [],
        timezone: "Europe/London",
      },
    });
    const methods: string[] = [];
    const result = await run(
      Effect.gen(function* dispatchSchedule() {
        const client = yield* makeSigenClient;
        const reviewed = yield* client.inspectControl(stationId, change, token);
        return yield* client
          .dispatchControl(stationId, change, token, reviewed)
          .pipe(Effect.result);
      }),
      (input, init) => {
        const method = init?.method ?? "GET";
        methods.push(method);
        const { pathname } = new URL(new Request(input).url);
        return Response.json({
          code: 0,
          data: method === "POST" ? false : expandedResponses[pathname],
        });
      },
    );
    expect(result).toMatchObject({ failure: { reason: "SchemaMismatch" } });
    expect(methods.filter((method) => method !== "GET")).toEqual(["POST"]);
  });

  it("uses an explicit station, normalizes capabilities and strips unrelated account data", async () => {
    const result = await run(
      Effect.gen(function* stationRead() {
        return yield* (yield* makeSigenClient).station(stationId, token);
      }),
      (input, init) => {
        expect(new Request(input).url).toBe(
          "https://api-eu.sigencloud.com/device/owner/station/home?stationId=12345",
        );
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer synthetic-access-token",
        );
        return Response.json({
          code: 0,
          data: { ...station, address: "must never escape", status: 777 },
        });
      },
    );
    expect(result).toMatchObject({
      capabilities: { acCharger: "unavailable", dcCharger: "unavailable" },
      providerStatus: 777,
      stationId: "12345",
    });
    expect(result).not.toHaveProperty("address");
  });

  it("rejects a provider response silently returning the default station", async () => {
    const result = await run(
      Effect.gen(function* stationRead() {
        return yield* (yield* makeSigenClient).station(stationId, token).pipe(Effect.result);
      }),
      () => Response.json({ code: 0, data: { ...station, stationId: 54_321 } }),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { reason: "PermissionDenied" },
    });
  });

  it("converts kW to W while keeping zero, null and absent timestamp distinct", async () => {
    const result = await run(
      Effect.gen(function* telemetryRead() {
        return yield* (yield* makeSigenClient).energyFlow(stationId, token);
      }),
      (input) => {
        expect(new Request(input).url).toBe(
          "https://api-eu.sigencloud.com/device/sigen/station/energyflow?id=12345",
        );
        return Response.json({ code: 0, data: { ...flow, loadPower: null } });
      },
    );
    expect(result).toMatchObject({
      batteryPowerW: -200,
      freshness: "unknown",
      gridPowerW: 0,
      loadPowerW: null,
      providerTimestamp: null,
      solarPowerW: 400,
    });
  });

  it.each([
    [401, "AuthenticationRequired"],
    [403, "PermissionDenied"],
    [429, "RateLimited"],
    [1000, "UpstreamUnavailable"],
  ])("rejects HTTP-200 application error %s", async (code, reason) => {
    const result = await run(
      Effect.gen(function* errorRead() {
        return yield* (yield* makeSigenClient).station(stationId, token).pipe(Effect.result);
      }),
      () =>
        Response.json({
          code,
          data: station,
          msg: "SECRET provider diagnostic",
        }),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { reason } });
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  it("retains the HTTP rejection status without provider bodies or headers", async () => {
    const result = await run(
      Effect.gen(function* forbiddenRead() {
        return yield* (yield* makeSigenClient).station(stationId, token).pipe(Effect.result);
      }),
      () =>
        new Response("SECRET provider body", {
          headers: { "x-diagnostic": "SECRET header" },
          status: 403,
        }),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { reason: "PermissionDenied", upstreamHttpStatus: 403 },
    });
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });

  it.each([
    [null, null],
    [" \t", null],
    [0, 0],
    ["0", 0],
    ["1700000000000", 1_700_000_000_000],
  ] as const)(
    "distinguishes missing and decimal provider time %j",
    async (dateCurrTimeStamp, providerTimestamp) => {
      const result = await run(
        Effect.gen(function* readFlow() {
          return yield* (yield* makeSigenClient).energyFlow(stationId, token);
        }),
        () => Response.json({ code: 0, data: { ...flow, dateCurrTimeStamp } }),
      );
      expect(result).toMatchObject({
        providerTimestamp,
        freshness: providerTimestamp === null ? "unknown" : "provider_timestamp",
      });
    },
  );

  it.each([
    {},
    { code: 0, data: { ...flow, batterySoc: "61.5" } },
    { code: 0, data: { ...flow, dateCurrTimeStamp: "yesterday" } },
    { code: 0, data: { ...flow, dateCurrTimeStamp: "0x10" } },
  ])("rejects schema drift", async (body) => {
    const result = await run(
      Effect.gen(function* invalidRead() {
        return yield* (yield* makeSigenClient).energyFlow(stationId, token).pipe(Effect.result);
      }),
      () => Response.json(body),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { reason: "SchemaMismatch" },
    });
  });

  it.each([true, false])(
    "decodes enveloped and standard OAuth token responses (%s)",
    async (enveloped) => {
      const input = Schema.decodeUnknownSync(Enrollment)({
        password: "fixture-password",
        stationId,
        username: "owner@example.invalid",
      });
      const result = await run(
        Effect.gen(function* login() {
          return yield* (yield* makeSigenClient).login(Redacted.make(input));
        }),
        (url, init) => {
          expect(new Request(url).url).toBe("https://api-eu.sigencloud.com/auth/oauth/token");
          expect(init?.method).toBe("POST");
          expect(new Headers(init?.headers).get("user-agent")).toBe("meal-planner-sigen/0.1.0");
          const data = {
            access_token: "new-access",
            expires_in: 3600,
            refresh_token: "new-refresh",
          };
          return Response.json(enveloped ? { code: 0, data } : data);
        },
      );
      expect(Redacted.value(result)).toMatchObject({
        accessToken: "new-access",
        refreshToken: "new-refresh",
      });
      expect(Redacted.value(result).expiresAt).toBeGreaterThan(Date.now() + 3_590_000);
    },
  );

  it("honors OAuth envelope failures even when token fields are present", async () => {
    const result = await run(
      Effect.gen(function* rejectedRefresh() {
        return yield* (yield* makeSigenClient).refresh(token).pipe(Effect.result);
      }),
      () =>
        Response.json({
          access_token: "misleading-access",
          code: 401,
          expires_in: 3600,
          refresh_token: "misleading-refresh",
        }),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { reason: "AuthenticationRequired" },
    });
  });

  it.each([
    [401, "", "AuthenticationRequired", 0],
    [401, null, "AuthenticationRequired", 0],
    [429, "", "RateLimited", 1],
    [429, null, "RateLimited", 1],
    [429, "placeholder", "RateLimited", 1],
  ] as const)(
    "handles OAuth code %i before token %j",
    async (code, access_token, reason, expected) => {
      let backoffs = 0;
      const result = await run(
        Effect.gen(function* refresh() {
          const client = yield* makeSigenClientWithBudget({
            beforeRequest: Effect.void,
            rateLimited: () =>
              Effect.sync(() => {
                backoffs += 1;
              }),
          });
          return yield* client.refresh(token).pipe(Effect.result);
        }),
        () =>
          Response.json({
            code,
            access_token,
            expires_in: 3600,
            refresh_token: "refresh",
          }),
      );
      expect(result).toMatchObject({ failure: { reason } });
      expect(backoffs).toBe(expected);
    },
  );

  it.each([true, false])("rejects malformed OAuth successes (%s)", async (wrapped) => {
    const data = {
      access_token: "",
      expires_in: 3600,
      refresh_token: "refresh",
    };
    const result = await run(
      Effect.gen(function* refresh() {
        return yield* (yield* makeSigenClient).refresh(token).pipe(Effect.result);
      }),
      () => Response.json(wrapped ? { code: 0, data } : data),
    );
    expect(result).toMatchObject({ failure: { reason: "SchemaMismatch" } });
  });

  it.each([-1, 0, 1])("limits valid station envelopes to 512 KiB (offset %i)", async (offset) => {
    const body = JSON.stringify({ code: 0, data: station, extra: "é" });
    const bytes = 512 * 1024 + offset;
    const result = await run(
      Effect.gen(function* readStation() {
        return yield* (yield* makeSigenClient).station(stationId, token).pipe(Effect.result);
      }),
      () => new Response(body + " ".repeat(bytes - Buffer.byteLength(body))),
    );
    expect(result).toMatchObject(
      offset > 0 ? { failure: { reason: "SchemaMismatch" } } : { success: { stationId } },
    );
  });

  it.each([true, false])(
    "spaces sends after a slow reservation write (restart %s)",
    async (restart) => {
      let state = emptyRequestBudget;
      let record: () => void;
      const times: number[] = [];
      await run(
        Effect.gen(function* sends() {
          const storage = {
            read: Effect.sync(() => state),
            write: (next: typeof state) =>
              Effect.gen(function* save() {
                if (state.reservations.length === 0) {
                  yield* Effect.sleep(900);
                }
                state = next;
              }),
          };
          const clock = yield* Clock.Clock;
          const makeClient = Effect.flatMap(makeRequestBudget(storage), makeSigenClientWithBudget);
          const first = yield* makeClient;
          const pair = yield* Effect.gen(function* pairOfReads() {
            yield* first.station(stationId, token);
            const second = restart ? yield* makeClient : first;
            yield* second.station(stationId, token);
          }).pipe(Effect.forkChild);
          record = () => {
            times.push(clock.currentTimeMillisUnsafe());
          };
          yield* TestClock.adjust(1300);
          yield* Fiber.join(pair);
        }).pipe(Effect.provide(TestClock.layer())),
        () => {
          record();
          return Response.json({ code: 0, data: station });
        },
      );
      expect(times).toEqual([900, 1300]);
    },
  );

  it.each([
    [new Response("not JSON"), { reason: "SchemaMismatch" }],
    [
      Response.json(
        { code: 0, data: station },
        { headers: { location: "https://unrelated.invalid" }, status: 302 },
      ),
      { reason: "UpstreamUnavailable", upstreamHttpStatus: 302 },
    ],
  ])("rejects provider response %# with the expected error", async (response, failure) => {
    const result = await run(
      Effect.gen(function* invalidResponse() {
        return yield* (yield* makeSigenClient).station(stationId, token).pipe(Effect.result);
      }),
      () => response,
    );
    expect(result).toMatchObject({ _tag: "Failure", failure });
  });
});

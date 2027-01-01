import type { Capture } from "@personal-apps/outcomes/http";
import { observeSessionAlarm } from "@personal-apps/outcomes/effect";
import type { ReadOutcome } from "@personal-apps/outcomes/read";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import {
  EnergyFlow,
  Enrollment,
  SigenFailure,
  Station,
  StationId,
  TokenBundle,
  failure,
} from "@personal/sigen";
import { BackupEventsInput } from "@personal/sigen/backup";
import { makeSigenClientWithBudget } from "@personal/sigen/client";
import type { SigenClient } from "@personal/sigen/client";
import { Effect, Redacted, Schema } from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";

import { SessionRecord, emptySession, makeSession } from "./session.js";
import { makeVault } from "./vault.js";

const key = Redacted.make("ab".repeat(32));
const stationId = Schema.decodeUnknownSync(StationId)("12345");
const otherStation = Schema.decodeUnknownSync(StationId)("54321");
const enrollment = Redacted.make(
  Schema.decodeUnknownSync(Enrollment)({
    password: "never-persist-this-password",
    stationId,
    username: "fixture@example.invalid",
  }),
);
const sample = Schema.decodeUnknownSync(Station)({
  batteryCapacityKwh: 12.3,
  capabilities: {
    acCharger: "unavailable",
    dcCharger: "unavailable",
    gateway: "available",
    solar: "available",
  },
  fetchedAt: 1,
  name: "Fixture station",
  onGrid: true,
  providerStatus: 1,
  solarCapacityKw: 4.6,
  stationId,
  timezone: "Europe/London",
});
const flow = Schema.decodeUnknownSync(EnergyFlow)({
  batteryPowerConvention: "positive_charge_negative_discharge",
  batteryPowerW: 100,
  batterySocPercent: 50,
  fetchedAt: 1,
  freshness: "unknown",
  gridPowerConvention: "provider_sign_unverified",
  gridPowerW: 200,
  loadPowerW: 1100,
  onGrid: true,
  providerStatus: 1,
  providerTimestamp: null,
  solarPowerW: 1000,
  stationId,
});
const run = async <A, E>(program: Effect.Effect<A, E>) =>
  await Effect.runPromise(program.pipe(Effect.scoped));

const boundaryTokens = (character: string) =>
  Redacted.make(
    Schema.decodeUnknownSync(TokenBundle)({
      accessToken: "a".repeat(16_384),
      expiresAt: Date.now() + 3_600_000,
      refreshToken: character.repeat(16_384),
    }),
  );

const fixture = () => {
  let record: SessionRecord = emptySession;
  let alarm: number | null = null;
  let count = 0;
  let revoked = false;
  const tokens: () => Redacted.Redacted<TokenBundle> = () =>
    Redacted.make({
      accessToken: `synthetic-access-${count}`,
      expiresAt: Date.now() + (count + 1) * 3_600_000,
      refreshToken: `synthetic-refresh-${count}`,
    });
  const storage = {
    read: Effect.sync(() => Schema.decodeUnknownSync(SessionRecord)(record)),
    write: (value: SessionRecord, at: number | null) =>
      Effect.sync(() => {
        record = value;
        alarm = at;
      }),
  };
  const client: SigenClient = {
    ...Effect.runSync(
      makeSigenClientWithBudget({
        beforeRequest: Effect.fail(failure("UnsupportedCapability")),
        rateLimited: () => Effect.void,
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("Unexpected synthetic HTTP request")),
        ),
      ),
    ),
    energyFlow: () => Effect.succeed(flow),
    login: () => Effect.sync(tokens),
    operatingMode: () =>
      Effect.succeed({
        fetchedAt: 1,
        profileId: -1,
        providerMode: 1,
        stationId,
      }),
    refresh: () =>
      Effect.suspend(() => {
        count += 1;
        return revoked ? Effect.fail(failure("AuthenticationRequired")) : Effect.succeed(tokens());
      }),
    station: () => Effect.succeed(sample),
  };
  return {
    alarm: () => alarm,
    client,
    count: () => count,
    expire: () => {
      if (record.session.phase === "ready") {
        record = {
          ...record,
          session: { ...record.session, expiresAt: Date.now() - 1 },
        };
      }
    },
    interruptRotation: () => {
      if (record.session.phase === "ready") {
        record = {
          ...record,
          session: { ...record.session, phase: "refreshing" },
        };
      }
    },
    make: async () => await run(makeSession(storage, key, client)),
    record: () => record,
    revoke: () => {
      revoked = true;
    },
    storage,
  };
};

const readFields = {
  version: 1,
  app: "sigen",
  hop: "client_read",
};

const checkRead = ({ operation, durationMs, ...fields }: Parameters<Capture>[0]) => {
  expect(operation).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  );
  expect(Number.isSafeInteger(durationMs)).toBe(true);
  expect(durationMs).toBeGreaterThanOrEqual(0);
  return fields;
};

describe("durable Sigen session", () => {
  it("leaves disabled alarms untouched and preserves failure identity on capture rejection", async () => {
    const problem = new Error("synthetic alarm");
    const task = Effect.fail(problem);
    expect(observeSessionAlarm("sigen", undefined)(task)).toBe(task);
    const outcomes: string[] = [];
    const observed = observeSessionAlarm("sigen", (entry) => {
      outcomes.push(entry.outcome);
      throw new Error("capture failed");
    })(task);
    expect(await Effect.runPromise(Effect.flip(observed))).toBe(problem);
    expect(outcomes).toEqual(["failed"]);
  });
  it("records alarm exits before authentication recovery and preserves state on sink failure", async () => {
    const f = fixture();
    const entries: Parameters<Capture>[0][] = [];
    const session = await run(
      makeSession(
        f.storage,
        key,
        {
          ...f.client,
          refresh: () => Effect.fail(failure("AuthenticationRequired")),
        },
        [],
        [],
        (entry) => {
          entries.push(entry);
          throw new Error("synthetic sink failure");
        },
      ),
    );
    await run(session.enroll(enrollment));
    expect(entries).toEqual([]);
    f.expire();
    await run(session.onAlarm);
    expect(f.record().session.phase).toBe("reauthentication_required");
    expect(f.alarm()).toBeNull();
    await run(session.onAlarm);
    expect(new Set(entries.map((e) => e.operation)).size).toBe(2);
    expect(entries.map(checkRead)).toStrictEqual(
      ["failed", "returned"].map((outcome) => ({
        app: "sigen",
        hop: "session_alarm",
        version: 1,
        attempt: 1,
        outcome,
      })),
    );
  });
  it("isolates rejected diagnostics and reports only attempted client reads", async () => {
    const f = fixture();
    const entries: ReadOutcome[] = [];
    const session = await run(
      makeSession(f.storage, key, f.client, [], [], async (entry) => {
        if (entry.hop === "client_read") {
          entries.push(entry);
        }
        await Promise.reject(new Error("synthetic capture failure"));
      }),
    );
    await run(session.enroll(enrollment));
    expect(await run(session.station(otherStation).pipe(Effect.result))).toMatchObject({
      failure: { reason: "PermissionDenied" },
    });
    expect(entries).toEqual([]);
    expect(await run(session.stations(stationId).pipe(Effect.flip))).toMatchObject({
      reason: "UnsupportedCapability",
    });
    const read = session.station(stationId);
    expect(await run(read)).toBe(sample);
    expect(await run(read)).toBe(sample);
    expect(entries.map(checkRead)).toStrictEqual([
      { ...readFields, attempt: 1, outcome: "failed" },
      { ...readFields, attempt: 1, outcome: "succeeded" },
      { ...readFields, attempt: 1, outcome: "succeeded" },
    ]);
    expect(new Set(entries.map((entry) => entry.operation)).size).toBe(3);
  });

  it("encrypts tokens, never persists the password, and survives reconstruction", async () => {
    const f = fixture();
    const initial = await f.make();
    await run(initial.enroll(enrollment));
    const persisted = JSON.stringify(f.record());
    expect(persisted).not.toContain("synthetic-access");
    expect(persisted).not.toContain("synthetic-refresh");
    expect(persisted).not.toContain("never-persist-this-password");
    const restored = await f.make();
    expect(await run(restored.station(stationId))).toEqual(sample);
    expect(f.alarm()).toBeGreaterThan(Date.now());
  });
  it("serializes simultaneous expired reads into a single rotation", async () => {
    const f = fixture();
    const session = await f.make();
    await run(session.enroll(enrollment));
    f.expire();
    await run(
      Effect.all(
        [session.station(stationId), session.station(stationId), session.operatingMode(stationId)],
        { concurrency: "unbounded" },
      ),
    );
    expect(f.count()).toBe(1);
  });
  it("round-trips maximal ASCII tokens and preserves them when reenrollment exceeds the envelope limit", async () => {
    const f = fixture();
    const enroll = async (character: string) => {
      const session = await run(
        makeSession(
          {
            ...f.storage,
            write: (record: SessionRecord, at: number | null) => {
              expect(Schema.is(SessionRecord)(record)).toBe(true);
              return f.storage.write(record, at);
            },
          },
          key,
          {
            ...f.client,
            login: () => Effect.succeed(boundaryTokens(character)),
          },
        ),
      );
      return await run(session.enroll(enrollment).pipe(Effect.result));
    };
    expect(await enroll("r")).toMatchObject({ _tag: "Success" });
    const saved = f.record();
    const alarm = f.alarm();
    expect(await enroll("一")).toMatchObject({
      _tag: "Failure",
      failure: { reason: "StorageUnavailable" },
    });
    expect(f.record()).toBe(saved);
    expect(f.alarm()).toBe(alarm);
    const restored = await f.make();
    expect(await run(restored.station(stationId))).toEqual(sample);
  });
  it("never saves an oversized renewed envelope or replays its consumed refresh on restart", async () => {
    const f = fixture();
    const session = await run(
      makeSession(f.storage, key, {
        ...f.client,
        refresh: (token) => f.client.refresh(token).pipe(Effect.as(boundaryTokens("一"))),
      }),
    );
    await run(session.enroll(enrollment));
    f.expire();
    expect(await run(session.onAlarm.pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { reason: "StorageUnavailable" },
    });
    expect(f.record().session.phase).toBe("refreshing");
    const restored = await f.make();
    await run(restored.onAlarm);
    expect(f.count()).toBe(1);
    expect(f.record().session.phase).toBe("reauthentication_required");
    expect(f.alarm()).toBeNull();
  });
  it("rotates three times across reconstructed services with an alarm committed each time", async () => {
    const f = fixture();
    const initial = await f.make();
    await run(initial.enroll(enrollment));
    const rotate = async (i: number) => {
      f.expire();
      const session = await f.make();
      await run(session.onAlarm);
      expect(f.count()).toBe(i);
      expect(f.alarm()).toBeGreaterThan(Date.now());
      expect(await run(session.station(stationId))).toEqual(sample);
    };
    await rotate(1);
    await rotate(2);
    await rotate(3);
    const restored = await f.make();
    const report = await run(restored.report);
    expect(report.renewals).toHaveLength(3);
    for (const renewal of report.renewals) {
      expect(renewal.trigger).toBe("alarm");
      expect(renewal.verification?.completedAt).toBeTypeOf("number");
      expect(renewal.verification?.energyFlowFailure).toBeNull();
      expect(renewal.verification?.stationFailure).toBeNull();
    }
  });
  it("keeps renewed tokens and records a temporary verification failure", async () => {
    const f = fixture();
    const client = {
      ...f.client,
      energyFlow: (_id: StationId, token: Redacted.Redacted) =>
        Effect.gen(function* unavailableTelemetry() {
          expect(f.record().session.phase).toBe("ready");
          expect(Redacted.value(token)).toBe("synthetic-access-1");
          return yield* failure("UpstreamUnavailable", 503);
        }),
    };
    const session = await run(makeSession(f.storage, key, client));
    await run(session.enroll(enrollment));
    f.expire();
    await run(session.onAlarm);
    const report = await run(session.report);
    expect(report.renewals[0]).toMatchObject({
      result: "renewed",
      verification: {
        energyFlowFailure: "UpstreamUnavailable",
        stationFailure: null,
      },
    });
    const health = await run(session.health);
    expect(health.state).toBe("connected");
    expect(f.alarm()).toBeGreaterThan(Date.now());
    const restored = await f.make();
    await run(restored.onAlarm);
    expect(f.count()).toBe(1);
  });
  it("clears credentials rejected by the post-renewal read without rotating again", async () => {
    const f = fixture();
    const session = await run(
      makeSession(f.storage, key, {
        ...f.client,
        energyFlow: () => Effect.fail(failure("AuthenticationRequired")),
      }),
    );
    await run(session.enroll(enrollment));
    f.expire();
    await run(session.onAlarm);
    const report = await run(session.report);
    expect(report.renewals[0]).toMatchObject({
      verification: { energyFlowFailure: "AuthenticationRequired" },
    });
    const health = await run(session.health);
    expect(health.state).toBe("reauthentication_required");
    expect(f.alarm()).toBeNull();
    await run(session.onAlarm);
    expect(f.count()).toBe(1);
  });
  it("retains committed tokens if saving read evidence fails", async () => {
    const f = fixture();
    const session = await run(
      makeSession(
        {
          ...f.storage,
          write: (record: SessionRecord, alarmAt: number | null) =>
            record.renewals.some((renewal) => renewal.verification !== undefined)
              ? Effect.fail(failure("StorageUnavailable"))
              : f.storage.write(record, alarmAt),
        },
        key,
        f.client,
      ),
    );
    await run(session.enroll(enrollment));
    f.expire();
    expect(await run(session.onAlarm.pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { reason: "StorageUnavailable" },
    });
    expect(f.record().session.phase).toBe("ready");
    expect(f.record().renewals[0]?.verification).toBeUndefined();
    const restored = await f.make();
    await run(restored.onAlarm);
    expect(f.count()).toBe(1);
    expect(f.record().renewals[0]?.verification).toMatchObject({
      energyFlowFailure: null,
      stationFailure: null,
    });
    expect(await run(restored.station(stationId))).toEqual(sample);
  });
  it.each([
    { entry: "read", rejected: false },
    { entry: "read", rejected: true },
    { entry: "command", rejected: false },
    { entry: "command", rejected: true },
  ])(
    "resumes verification before $entry after restart, rejected=$rejected",
    async ({ entry, rejected }) => {
      const f = fixture();
      const initial = await f.make();
      await run(initial.enroll(enrollment));
      f.expire();
      const now = Date.now();
      const client = {
        ...f.client,
        energyFlow: () =>
          rejected ? Effect.fail(failure("AuthenticationRequired")) : Effect.succeed(flow),
        refresh: (token: Redacted.Redacted) =>
          f.client.refresh(token).pipe(
            Effect.map((bundle) =>
              Redacted.make({
                ...Redacted.value(bundle),
                expiresAt: now + 61_000,
              }),
            ),
          ),
      };
      await run(
        Effect.gen(function* restartBeforeAlarm() {
          yield* TestClock.setTime(now);
          const session = yield* makeSession(
            {
              ...f.storage,
              write: (record: SessionRecord, at: number | null) =>
                record.renewals.at(-1)?.verification
                  ? Effect.fail(failure("StorageUnavailable"))
                  : f.storage.write(record, at),
            },
            key,
            client,
          );
          expect(yield* Effect.result(session.station(stationId))).toMatchObject({
            failure: { reason: "StorageUnavailable" },
          });
          expect(f.record().renewals[0]?.verification).toBeUndefined();
          expect(f.alarm()).toBe(now + 30_500);
          yield* TestClock.setTime(now + 2000);
          const restored = yield* makeSession(f.storage, key, client);
          const access =
            entry === "read"
              ? restored.operatingMode(stationId).pipe(Effect.asVoid)
              : restored.withConnection(stationId, () =>
                  Effect.sync(() => {
                    expect(rejected).toBe(false);
                    expect(f.record().renewals[0]?.verification).toBeDefined();
                  }),
                );
          const result = yield* Effect.result(access);
          expect(f.count()).toBe(1);
          expect(f.record().renewals).toMatchObject([
            {
              trigger: "read",
              verification: {
                completedAt: now + 2000,
                energyFlowFailure: rejected ? "AuthenticationRequired" : null,
                stationFailure: null,
              },
            },
          ]);
          if (rejected) {
            expect(result).toMatchObject({
              failure: { reason: "AuthenticationRequired" },
            });
            expect(f.record().session.phase).toBe("reauthentication_required");
            expect(f.alarm()).toBeNull();
          } else {
            expect(result._tag).toBe("Success");
            expect(f.record().session.phase).toBe("ready");
          }
        }).pipe(Effect.provide(TestClock.layer())),
      );
    },
  );
  it.each([30_000, 3_600_000])(
    "resumes rejected read verification after its evidence write fails, lifetime=%s",
    async (lifetime) => {
      const f = fixture();
      let failWrite = true;
      let probes = 0;
      const storage = {
        ...f.storage,
        write: (record: SessionRecord, alarmAt: number | null) =>
          record.renewals.some((renewal) => renewal.verification !== undefined) && failWrite
            ? Effect.fail(failure("StorageUnavailable"))
            : f.storage.write(record, alarmAt),
      };
      const client = {
        ...f.client,
        energyFlow: () =>
          Effect.suspend(() => {
            probes += 1;
            return Effect.fail(failure("AuthenticationRequired"));
          }),
        refresh: (token: Redacted.Redacted) =>
          f.client.refresh(token).pipe(
            Effect.map((bundle) =>
              Redacted.make({
                ...Redacted.value(bundle),
                expiresAt: Date.now() + lifetime,
              }),
            ),
          ),
      };
      const session = await run(makeSession(storage, key, client));
      await run(session.enroll(enrollment));
      f.expire();
      expect(await run(session.onAlarm.pipe(Effect.result))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "StorageUnavailable" },
      });
      expect(f.record().session.phase).toBe("ready");
      expect(f.alarm()).toBeLessThanOrEqual(Date.now() + 60_000);
      failWrite = false;
      const restarted = await run(makeSession(storage, key, client));
      await run(restarted.onAlarm);
      expect(probes).toBe(2);
      expect(f.count()).toBe(1);
      expect(f.record().session.phase).toBe("reauthentication_required");
      expect(f.alarm()).toBeNull();
      expect(f.record().renewals[0]?.verification).toMatchObject({
        energyFlowFailure: "AuthenticationRequired",
        stationFailure: null,
      });
    },
  );
  it("preserves credentials and reschedules renewal when the account budget rejects before dispatch", async () => {
    const f = fixture();
    let deny = true;
    const client = {
      ...f.client,
      refresh: (token: Redacted.Redacted) =>
        deny
          ? Effect.fail(new SigenFailure({ reason: "RateLimited", requestNotSent: true }))
          : f.client.refresh(token),
    };
    const session = await run(makeSession(f.storage, key, client));
    await run(session.enroll(enrollment));
    f.expire();
    const secret = f.record().session;
    expect(await run(session.onAlarm.pipe(Effect.result))).toMatchObject({
      failure: { reason: "RateLimited" },
    });
    expect(f.record().session).toEqual(secret);
    expect(f.record().renewals).toEqual([]);
    expect(f.count()).toBe(0);
    expect(f.alarm()).toBeGreaterThan(Date.now());
    deny = false;
    await run(session.onAlarm);
    expect(f.record().session.phase).toBe("ready");
    expect(f.record().successfulRenewals).toBe(1);
    expect(f.count()).toBe(1);
  });
  it("does not replay a refresh after interrupted rotation", async () => {
    const f = fixture();
    const initial = await f.make();
    await run(initial.enroll(enrollment));
    f.interruptRotation();
    const restored = await f.make();
    await run(restored.onAlarm);
    expect(f.count()).toBe(0);
    expect(f.alarm()).toBeNull();
    expect(await run(restored.health)).toMatchObject({
      state: "reauthentication_required",
    });
  });
  it("clears revoked tokens and requires a new enrollment", async () => {
    const f = fixture();
    const session = await f.make();
    await run(session.enroll(enrollment));
    f.expire();
    f.revoke();
    const result = await run(session.station(stationId).pipe(Effect.result));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { reason: "AuthenticationRequired" },
    });
    expect(f.record().session.phase).toBe("reauthentication_required");
    expect(f.alarm()).toBeNull();
  });
  it.each([false, true])("renews at most once per rejected read, expired=%s", async (expired) => {
    const f = fixture();
    let rejected = false;
    const client = {
      ...f.client,
      station: () =>
        rejected ? Effect.fail(failure("AuthenticationRequired")) : Effect.succeed(sample),
    };
    const session = await run(makeSession(f.storage, key, client));
    await run(session.enroll(enrollment));
    if (expired) {
      f.expire();
    }
    rejected = true;
    expect(await run(session.station(stationId).pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { reason: "AuthenticationRequired" },
    });
    expect(f.count()).toBe(1);
    expect(f.record().session.phase).toBe("reauthentication_required");
  });

  it("accepts a valid shorter-lived token when renewing a rejected access token", async () => {
    const f = fixture();
    let rejected = false;
    const nextExpiry = Date.now() + 120_000;
    const client = {
      ...f.client,
      refresh: () =>
        Effect.sync(() => {
          rejected = false;
          return Redacted.make({
            accessToken: "new-access",
            expiresAt: nextExpiry,
            refreshToken: "new-refresh",
          });
        }),
      station: () =>
        rejected ? Effect.fail(failure("AuthenticationRequired")) : Effect.succeed(sample),
    };
    const entries: ReadOutcome[] = [];
    const session = await run(
      makeSession(f.storage, key, client, [], [], (entry) => {
        if (entry.hop === "client_read") {
          entries.push(entry);
        }
        throw new Error("synthetic capture failure");
      }),
    );
    await run(session.enroll(enrollment));
    rejected = true;
    expect(await run(session.station(stationId))).toEqual(sample);
    expect(entries.map(checkRead)).toStrictEqual([
      { ...readFields, attempt: 1, outcome: "failed" },
      { ...readFields, attempt: 2, outcome: "succeeded" },
    ]);
    expect(entries[1]?.operation).toBe(entries[0]?.operation);
    expect(await run(session.health)).toMatchObject({
      accessTokenExpiresAt: nextExpiry,
      state: "connected",
    });
    expect(f.alarm()).toBe(nextExpiry - 60_000);
  });

  it("does not replay a consumed refresh after its rotated-token commit fails", async () => {
    const f = fixture();
    const storage = {
      ...f.storage,
      write: (record: SessionRecord, alarmAt: number | null) =>
        record.session.phase === "ready" && record.successfulRenewals > 0
          ? Effect.fail(failure("StorageUnavailable"))
          : f.storage.write(record, alarmAt),
    };
    const session = await run(makeSession(storage, key, f.client));
    await run(session.enroll(enrollment));
    f.expire();
    expect(await run(session.onAlarm.pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { reason: "StorageUnavailable" },
    });
    expect(f.record().session.phase).toBe("refreshing");
    const restored = await f.make();
    await run(restored.onAlarm);
    expect(f.count()).toBe(1);
    expect(f.record().session.phase).toBe("reauthentication_required");
  });

  it("rejects unrelated station IDs before any provider call", async () => {
    const f = fixture();
    const initial = await f.make();
    await run(initial.enroll(enrollment));
    const client = vi.mockObject(f.client, { spy: true });
    const session = await run(makeSession(f.storage, key, client));
    const result = await run(session.station(otherStation).pipe(Effect.result));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { reason: "PermissionDenied" },
    });
    await Promise.all(
      [
        session
          .backupHistory({ page: 1, pageSize: 10, stationId: otherStation })
          .pipe(Effect.asVoid),
        session.energySavingSettings(otherStation).pipe(Effect.asVoid),
        session
          .backupEvents(
            Schema.decodeUnknownSync(BackupEventsInput)({
              endDate: "2026-10-31",
              page: 1,
              startDate: "2026-10-01",
              stationId: otherStation,
            }),
          )
          .pipe(Effect.asVoid),
        session.energyCapabilities(otherStation).pipe(Effect.asVoid),
        session.batteryDischargePriority(otherStation).pipe(Effect.asVoid),
        session.thirdPartyDevices(otherStation).pipe(Effect.asVoid),
        session.stations(otherStation).pipe(Effect.asVoid),
        session.stationCapabilities(otherStation).pipe(Effect.asVoid),
        session.profileTemplates(otherStation).pipe(Effect.asVoid),
        session
          .energyProfile({
            stationId: otherStation,
            target: { kind: "current" },
          })
          .pipe(Effect.asVoid),
        session.solarPriority(otherStation).pipe(Effect.asVoid),
        session.smartLoads(otherStation).pipe(Effect.asVoid),
        session.smartLoad({ loadPath: 1, stationId: otherStation }).pipe(Effect.asVoid),
        session.loadCapabilities(otherStation).pipe(Effect.asVoid),
        session.systemCards(otherStation).pipe(Effect.asVoid),
        session.preheatingSettings(otherStation).pipe(Effect.asVoid),
      ].map(async (read) => {
        expect(await run(read.pipe(Effect.result))).toMatchObject({
          _tag: "Failure",
          failure: { reason: "PermissionDenied" },
        });
      }),
    );
    expect(f.count()).toBe(0);
    for (const method of Object.values(client)) {
      expect(method).not.toHaveBeenCalled();
    }
    expect(await run(session.station(stationId))).toEqual(sample);
    expect(client.station).toHaveBeenCalledOnce();
  });
  it("does not rotate on an early alarm and disconnect removes the alarm", async () => {
    const f = fixture();
    const session = await f.make();
    await run(session.enroll(enrollment));
    await run(session.onAlarm);
    expect(f.count()).toBe(0);
    await run(session.disconnect);
    expect(f.alarm()).toBeNull();
    expect(f.record()).toEqual(emptySession);
  });
  it("rejects tampered ciphertext and a different encryption key", async () => {
    const vault = makeVault(key);
    const encrypted = await run(
      vault.encrypt(Redacted.make({ kind: "enrollment", value: Redacted.value(enrollment) })),
    );
    const damaged = {
      ...encrypted,
      cipher: `${encrypted.cipher.startsWith("A") ? "B" : "A"}${encrypted.cipher.slice(1)}`,
    };
    expect(await run(vault.decrypt(damaged).pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { reason: "StorageUnavailable" },
    });
    expect(
      await run(
        makeVault(Redacted.make("cd".repeat(32)))
          .decrypt(encrypted)
          .pipe(Effect.result),
      ),
    ).toMatchObject({ _tag: "Failure" });
  });
});

const connectionAction = gen.constantFrom(
  "enroll",
  "disconnect",
  "denied",
  "writeFailed",
  "refresh",
);

propTest(
  "reconstructed connections rotate identity only after verified enrollment commits",
  { seed: 170_423, maxRuns: 32, failureDir: "none" },
  property(gen.array(connectionAction, { minLength: 1, maxLength: 6 }), async (steps) => {
    const f = fixture();
    const seen = new Set<string>();
    await run(
      Effect.gen(function* connections() {
        for (const step of ["enroll", ...steps]) {
          const session = yield* makeSession(
            step === "writeFailed"
              ? { ...f.storage, write: () => Effect.fail(failure("StorageUnavailable")) }
              : f.storage,
            key,
            step === "denied"
              ? { ...f.client, station: () => Effect.fail(failure("PermissionDenied")) }
              : f.client,
          );
          const previous = f.record();
          const alarm = f.alarm();
          if (step === "disconnect") {
            yield* session.disconnect;
            expect(f.record()).toEqual(emptySession);
            expect(f.alarm()).toBeNull();
          } else if (step === "refresh") {
            if (previous.session.phase === "ready") {
              f.expire();
              yield* session.station(stationId);
              expect(f.record().session).toMatchObject({
                phase: "ready",
                connectionId: previous.session.connectionId,
              });
            } else {
              expect(yield* Effect.result(session.station(stationId))).toMatchObject({
                failure: { reason: "AuthenticationRequired" },
              });
            }
          } else if (step === "enroll") {
            yield* session.enroll(enrollment);
            const { session: saved, renewals, successfulRenewals } = f.record();
            if (saved.phase !== "ready") {
              throw new Error("Expected committed connection");
            }
            expect(seen.has(saved.connectionId)).toBe(false);
            seen.add(saved.connectionId);
            expect(renewals).toEqual([]);
            expect(successfulRenewals).toBe(0);
            expect(f.alarm()).toBe(saved.expiresAt - 60_000);
          } else {
            expect(yield* Effect.result(session.enroll(enrollment))).toMatchObject({
              failure: { reason: step === "denied" ? "PermissionDenied" : "StorageUnavailable" },
            });
            expect(f.record()).toEqual(previous);
            expect(f.alarm()).toBe(alarm);
          }
        }
      }),
    );
  }),
);

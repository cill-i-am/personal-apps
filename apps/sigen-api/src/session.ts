import { observeSessionAlarm } from "@personal-apps/outcomes/effect";
import { emit } from "@personal-apps/outcomes/http";
import type { Capture } from "@personal-apps/outcomes/http";
import type { ReadOutcome } from "@personal-apps/outcomes/read";
import { ConnectionStatus, FailureReason, StationId, Timestamp, failure } from "@personal/sigen";
import type {
  ActiveProfileLimitScope,
  ControlOperation,
  Enrollment,
  SigenFailure,
  TokenBundle,
} from "@personal/sigen";
import type { SigenClient } from "@personal/sigen/client";
import { Clock, Effect, Exit, Redacted, Schema, Semaphore, absurd } from "effect";

import {
  planAlarm,
  readRecovery,
  transitionConnection,
  transitionRenewal,
} from "./session-machine.js";
import { EncryptedSecret, makeVault } from "./vault.js";

const Renewal = Schema.Struct({
  newExpiry: Schema.NullOr(Timestamp),
  previousExpiry: Timestamp,
  result: Schema.Literals(["renewed", "reauthentication_required"]),
  startedAt: Timestamp,
  trigger: Schema.optionalKey(Schema.Literals(["alarm", "read"])),
  verification: Schema.optionalKey(
    Schema.Struct({
      completedAt: Timestamp,
      energyFlowFailure: Schema.NullOr(FailureReason),
      stationFailure: Schema.NullOr(FailureReason),
    }),
  ),
});
export const SessionReport = Schema.Struct({
  health: ConnectionStatus,
  renewals: Schema.Array(Renewal).check(Schema.isMaxLength(5)),
});
const Active = {
  connectionId: Schema.String,
  expiresAt: Timestamp,
  secret: EncryptedSecret,
  stationId: StationId,
};
const SessionRecordSchema = Schema.Struct({
  renewals: Schema.Array(Renewal).check(Schema.isMaxLength(5)),
  session: Schema.Union([
    Schema.Struct({ phase: Schema.Literal("disconnected") }),
    Schema.Struct({ phase: Schema.Literal("reauthentication_required") }),
    Schema.Struct({ phase: Schema.Literal("ready"), ...Active }),
    Schema.Struct({ phase: Schema.Literal("refreshing"), ...Active }),
  ]),
  successfulRenewals: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
});
export type SessionRecord = typeof SessionRecordSchema.Type;
export { SessionRecordSchema as SessionRecord };
export { emptySession } from "./session-machine.js";
export interface SessionStorage<R = never> {
  readonly read: Effect.Effect<SessionRecord, SigenFailure, R>;
  readonly write: (
    record: SessionRecord,
    alarmAt: number | null,
  ) => Effect.Effect<void, SigenFailure, R>;
}

const connectionState = (phase: SessionRecord["session"]["phase"]) => {
  if (phase === "ready") {
    return "connected";
  }
  return phase === "disconnected" ? "disconnected" : "reauthentication_required";
};

const beginRead = (capture: Capture | undefined) => {
  if (!capture) {
    return null;
  }
  try {
    return { capture, operation: crypto.randomUUID() };
  } catch {
    return null;
  }
};

const observeRead = <A>(
  task: Effect.Effect<A, SigenFailure>,
  attempt: ReadOutcome["attempt"],
  read: ReturnType<typeof beginRead>,
) => {
  if (!read) {
    return task;
  }
  let start: number;
  try {
    start = performance.now();
  } catch {
    return task;
  }
  return task.pipe(
    Effect.onExit((exit) =>
      Effect.sync(() => {
        try {
          const durationMs = Math.round(performance.now() - start);
          if (!Number.isSafeInteger(durationMs) || durationMs < 0) {
            return false;
          }
          return emit(read.capture, {
            version: 1,
            app: "sigen",
            hop: "client_read",
            operation: read.operation,
            attempt,
            durationMs,
            outcome: Exit.isSuccess(exit) ? "succeeded" : "failed",
          });
        } catch {
          return false;
        }
      }),
    ),
  );
};

/** One instance per account DO. The semaphore covers enrollment, renewal, reads, and disconnect. */
export const makeSession = <R>(
  storage: SessionStorage<R>,
  encryptionKey: Redacted.Redacted,
  client: SigenClient,
  enabledOperations: readonly ControlOperation[] = [],
  enabledActiveProfileLimits: readonly ActiveProfileLimitScope[] = [],
  capture?: Capture,
) =>
  Effect.gen(function* constructSession() {
    const lock = yield* Semaphore.make(1);
    const vault = makeVault(encryptionKey);
    const replaceConnection = (event: Parameters<typeof transitionConnection>[0]) => {
      const { record, alarmAt } = transitionConnection(event);
      return storage.write(record, alarmAt);
    };
    const commit = (record: SessionRecord, event: Parameters<typeof transitionRenewal>[1]) =>
      Effect.fromResult(transitionRenewal(record, event)).pipe(
        Effect.flatMap((next) =>
          storage.write(next.record, next.alarmAt).pipe(Effect.as(next.record)),
        ),
      );
    const clear = (record: SessionRecord) =>
      commit(record, { type: "invalidate" }).pipe(Effect.asVoid);
    const decryptTokens = (input: EncryptedSecret) =>
      vault.decrypt(input).pipe(
        Effect.flatMap((secret) => {
          const value = Redacted.value(secret);
          return value.kind === "tokens"
            ? Effect.succeed(Redacted.make(value.value))
            : Effect.fail(failure("StorageUnavailable"));
        }),
      );
    const encryptTokens = (tokens: Redacted.Redacted<TokenBundle>) =>
      vault.encrypt(Redacted.make({ kind: "tokens", value: Redacted.value(tokens) }));
    const verifyRenewal = (stationId: StationId, tokens: Redacted.Redacted<TokenBundle>) =>
      Effect.gen(function* verifyRenewedReads() {
        const token = Redacted.make(Redacted.value(tokens).accessToken);
        const [station, energyFlow] = yield* Effect.all(
          [
            client.station(stationId, token).pipe(Effect.result),
            client.energyFlow(stationId, token).pipe(Effect.result),
          ],
          { concurrency: 2 },
        );
        const verification = {
          completedAt: yield* Clock.currentTimeMillis,
          energyFlowFailure: energyFlow._tag === "Failure" ? energyFlow.failure.reason : null,
          stationFailure: station._tag === "Failure" ? station.failure.reason : null,
        };
        const record = yield* storage.read;
        const verified = yield* commit(record, {
          type: "verified",
          verification,
        });
        if (verified.session.phase === "reauthentication_required") {
          yield* failure("AuthenticationRequired");
        }
      });
    const refresh = (record: SessionRecord, trigger: "alarm" | "read") =>
      Effect.gen(function* rotateSession() {
        const { session } = record;
        if (session.phase !== "ready") {
          yield* clear(record);
          return yield* failure("AuthenticationRequired");
        }
        const tokens = yield* decryptTokens(session.secret);
        const startedAt = yield* Clock.currentTimeMillis;

        const rotating = yield* commit(record, {
          type: "start",
          now: startedAt,
        });
        const result = yield* client
          .refresh(Redacted.make(Redacted.value(tokens).refreshToken))
          .pipe(Effect.result);
        const now = yield* Clock.currentTimeMillis;
        if (result._tag === "Failure") {
          const failed = yield* commit(rotating, {
            type: "failed",
            error: result.failure,
            now,
            startedAt,
            trigger,
          });
          return yield* failed.session.phase === "ready"
            ? result.failure
            : failure("AuthenticationRequired");
        }
        const renewed = yield* commit(rotating, {
          type: "renewed",
          expiresAt: Redacted.value(result.success).expiresAt,
          secret: yield* encryptTokens(result.success),
          now,
          startedAt,
          trigger,
        });
        if (renewed.session.phase !== "ready") {
          return yield* failure("AuthenticationRequired");
        }
        yield* verifyRenewal(session.stationId, result.success);
        return result.success;
      });
    const tokensFor = (stationId: StationId) =>
      Effect.gen(function* selectCredentials() {
        const record = yield* storage.read;
        const { session } = record;
        if (session.phase === "refreshing") {
          yield* clear(record);
          return yield* failure("AuthenticationRequired");
        }
        if (session.phase !== "ready") {
          return yield* failure("AuthenticationRequired");
        }
        if (session.stationId !== stationId) {
          return yield* failure("PermissionDenied");
        }
        const action = planAlarm(record, yield* Clock.currentTimeMillis);
        if (action.type === "refresh") {
          return { renewed: true, tokens: yield* refresh(record, "read") };
        }
        const tokens = yield* decryptTokens(session.secret);
        if (action.type === "verify") {
          yield* verifyRenewal(stationId, tokens);
        }
        return { renewed: action.type === "verify", tokens };
      });
    const read = <A>(
      stationId: StationId,
      operation: (token: Redacted.Redacted) => Effect.Effect<A, SigenFailure>,
    ) =>
      lock.withPermits(1)(
        Effect.gen(function* readWithCredentials() {
          const credentials = yield* tokensFor(stationId);
          const observation = beginRead(capture);
          const first = yield* observeRead(
            operation(Redacted.make(Redacted.value(credentials.tokens).accessToken)),
            1,
            observation,
          ).pipe(Effect.result);
          if (first._tag === "Success") {
            return first.success;
          }
          const recovery = readRecovery(first.failure.reason, credentials.renewed);
          if (recovery === "propagate") {
            return yield* first.failure;
          }
          if (recovery === "invalidate") {
            yield* clear(yield* storage.read);
            return yield* failure("AuthenticationRequired");
          }
          const renewed = yield* refresh(yield* storage.read, "read");
          return yield* observeRead(
            operation(Redacted.make(Redacted.value(renewed).accessToken)),
            2,
            observation,
          ).pipe(
            Effect.tapError((reason) =>
              readRecovery(reason.reason, true) === "invalidate"
                ? storage.read.pipe(Effect.flatMap(clear))
                : Effect.void,
            ),
          );
        }),
      );
    const readStation =
      <A>(
        vendor: (stationId: StationId, token: Redacted.Redacted) => Effect.Effect<A, SigenFailure>,
      ) =>
      (stationId: StationId) =>
        read(stationId, (token) => vendor(stationId, token));

    const readStationInput =
      <I extends { readonly stationId: StationId }, A>(
        vendor: (input: I, token: Redacted.Redacted) => Effect.Effect<A, SigenFailure>,
      ) =>
      (input: I) =>
        read(input.stationId, (token) => vendor(input, token));

    const health = storage.read.pipe(
      Effect.flatMap((record) => {
        const { session } = record;
        const status = {
          accessTokenExpiresAt: "expiresAt" in session ? session.expiresAt : null,
          controls: enabledOperations.length > 0 ? "enabled" : "disabled_pending_acceptance",
          enabledOperations,
          state: connectionState(session.phase),
          stationId: "stationId" in session ? session.stationId : null,
          successfulRenewals: record.successfulRenewals,
        };
        return Schema.decodeUnknownEffect(ConnectionStatus)(
          enabledActiveProfileLimits.length === 0
            ? status
            : { ...status, enabledActiveProfileLimits },
        ).pipe(Effect.mapError(() => failure("StorageUnavailable")));
      }),
    );
    return {
      acChargerCurrent: readStationInput(client.acChargerCurrent),
      acChargerSettings: readStationInput(client.acChargerSettings),
      aioDevices: readStation(client.aioDevices),
      aioPowerStatus: readStationInput(client.aioPowerStatus),
      alarms: readStationInput(client.alarms),
      automationSettings: readStation(client.automationSettings),
      backupEvents: readStationInput(client.backupEvents),
      backupHistory: readStationInput(client.backupHistory),
      batteryDischargePriority: readStation(client.batteryDischargePriority),
      batterySettings: readStation(client.batterySettings),
      chargerSchedules: readStationInput(client.chargerSchedules),
      chargerStatus: readStationInput(client.chargerStatus),
      chargers: readStation(client.chargers),
      dcChargerSettings: readStationInput(client.dcChargerSettings),
      deviceInfo: readStationInput(client.deviceInfo),
      deviceValues: readStationInput(client.deviceValues),
      disconnect: lock.withPermits(1)(replaceConnection({ type: "disconnect" })),
      energyCapabilities: readStation(client.energyCapabilities),
      energyFlow: readStation(client.energyFlow),
      energyHistory: readStationInput(client.energyHistory),
      energyProfile: readStationInput(client.energyProfile),
      energySavingSettings: readStation(client.energySavingSettings),
      enroll: (input: Redacted.Redacted<Enrollment>) =>
        lock.withPermits(1)(
          Effect.gen(function* enrollSession() {
            const enrollment = Redacted.value(input);
            const tokens = yield* client.login(input);
            yield* client.station(
              enrollment.stationId,
              Redacted.make(Redacted.value(tokens).accessToken),
            );
            const { expiresAt } = Redacted.value(tokens);
            yield* replaceConnection({
              type: "enrolled",
              connectionId: crypto.randomUUID(),
              expiresAt,
              secret: yield* encryptTokens(tokens),
              stationId: enrollment.stationId,
            });
            return yield* health;
          }),
        ),
      forecast: readStationInput(client.forecast),
      gateway: readStation(client.gateway),
      gridDevices: readStation(client.gridDevices),
      gridSettings: readStation(client.gridSettings),
      health: lock.withPermits(1)(health),
      loadCapabilities: readStation(client.loadCapabilities),
      manualOverride: readStation(client.manualOverride),
      onAlarm: lock.withPermits(1)(
        Effect.gen(function* handleRenewalAlarm() {
          const record = yield* storage.read;
          const action = planAlarm(record, yield* Clock.currentTimeMillis);
          switch (action.type) {
            case "ignore": {
              return;
            }
            case "invalidate": {
              yield* clear(record);
              return;
            }
            case "verify": {
              yield* verifyRenewal(
                action.session.stationId,
                yield* decryptTokens(action.session.secret),
              );
              return;
            }
            case "reschedule": {
              yield* storage.write(record, action.due);
              return;
            }
            case "refresh": {
              yield* refresh(record, "alarm");
              return;
            }
            default: {
              absurd<never>(action);
            }
          }
        }).pipe(
          observeSessionAlarm("sigen", capture),
          Effect.catchTag("SigenFailure", (failureValue) =>
            failureValue.reason === "AuthenticationRequired"
              ? Effect.void
              : Effect.fail(failureValue),
          ),
        ),
      ),
      operatingMode: readStation(client.operatingMode),
      operatingModes: readStation(client.operatingModes),
      peakShavingSchedule: readStation(client.peakShavingSchedule),
      predictionPlan: readStation(client.predictionPlan),
      preheatingSettings: readStation(client.preheatingSettings),
      profileTemplates: readStation(client.profileTemplates),
      report: lock.withPermits(1)(
        Effect.gen(function* reportSession() {
          return {
            health: yield* health,
            renewals: (yield* storage.read).renewals,
          };
        }),
      ),
      smartLoad: readStationInput(client.smartLoad),
      smartLoadConsumption: readStationInput(client.smartLoadConsumption),
      smartLoadControlSettings: readStationInput(client.smartLoadControlSettings),
      smartLoads: readStation(client.smartLoads),
      solarPriority: readStation(client.solarPriority),
      solarSettings: readStation(client.solarSettings),
      station: readStation(client.station),
      stationCapabilities: readStation(client.stationCapabilities),
      stationConsumption: readStationInput(client.stationConsumption),
      stationIncome: readStationInput(client.stationIncome),
      stationStatus: readStation(client.stationStatus),
      stations: readStation(client.stations),
      systemCards: readStation(client.systemCards),
      tariffs: readStation(client.tariffs),
      thirdPartyDevices: readStation(client.thirdPartyDevices),
      timeOfUseSettings: readStation(client.timeOfUseSettings),
      topology: readStation(client.topology),

      withConnection: <A, E, R2>(
        stationId: StationId,
        operation: (token: Redacted.Redacted, connectionId: string) => Effect.Effect<A, E, R2>,
      ) =>
        lock.withPermits(1)(
          Effect.gen(function* useConnection() {
            const credentials = yield* tokensFor(stationId);
            const record = yield* storage.read;
            if (record.session.phase !== "ready") {
              return yield* failure("AuthenticationRequired");
            }
            return yield* operation(
              Redacted.make(Redacted.value(credentials.tokens).accessToken),
              record.session.connectionId,
            );
          }),
        ),
    };
  });

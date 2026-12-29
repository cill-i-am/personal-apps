import { failure } from "@personal/sigen";
import type { SigenFailure } from "@personal/sigen";
import { Result, absurd } from "effect";

import type { SessionRecord } from "./session.js";
import type { EncryptedSecret } from "./vault.js";

type Session = SessionRecord["session"];
type Ready = Extract<Session, { phase: "ready" }>;
type Renewal = SessionRecord["renewals"][number];
interface Attempt {
  startedAt: number;
  trigger: "alarm" | "read";
}
type RenewalEvent =
  | { type: "start"; now: number }
  | (Attempt & { type: "failed"; error: SigenFailure; now: number })
  | (Attempt & {
      type: "renewed";
      secret: EncryptedSecret;
      expiresAt: number;
      now: number;
    })
  | { type: "verified"; verification: NonNullable<Renewal["verification"]> }
  | { type: "invalidate" };

interface Commit {
  readonly record: SessionRecord;
  readonly alarmAt: number | null;
}

export const refreshMarginMs = 60_000;

export const emptySession: SessionRecord = {
  renewals: [],
  session: { phase: "disconnected" },
  successfulRenewals: 0,
};

type ConnectionEvent = { type: "disconnect" } | ({ type: "enrolled" } & Omit<Ready, "phase">);

export const transitionConnection: (event: ConnectionEvent) => Commit = (event) => {
  switch (event.type) {
    case "disconnect": {
      return { alarmAt: null, record: emptySession };
    }
    case "enrolled": {
      const { connectionId, expiresAt, secret, stationId } = event;
      return {
        alarmAt: expiresAt - refreshMarginMs,
        record: {
          ...emptySession,
          session: { phase: "ready", connectionId, expiresAt, secret, stationId },
        },
      };
    }
    default: {
      return absurd<never>(event);
    }
  }
};

const revoke: (record: SessionRecord) => Commit = (record) => ({
  alarmAt: null,
  record: { ...record, session: { phase: "reauthentication_required" } },
});

const pendingVerification = (session: Ready, last: Renewal | undefined) =>
  last?.trigger !== undefined &&
  last.result === "renewed" &&
  last.newExpiry === session.expiresAt &&
  last.verification === undefined;

export const planAlarm = (record: SessionRecord, now: number) => {
  const { session } = record;
  switch (session.phase) {
    case "disconnected":
    case "reauthentication_required": {
      return { type: "ignore" } as const;
    }
    case "refreshing": {
      return { type: "invalidate" } as const;
    }
    case "ready": {
      if (now < session.expiresAt && pendingVerification(session, record.renewals.at(-1))) {
        return { session, type: "verify" } as const;
      }
      const due = session.expiresAt - refreshMarginMs;
      return now < due ? ({ due, type: "reschedule" } as const) : ({ type: "refresh" } as const);
    }
    default: {
      return absurd<never>(session);
    }
  }
};

const completedRenewal: (
  record: SessionRecord,
  event: Extract<RenewalEvent, { type: "renewed" | "failed" }>,
) => Result.Result<Commit, SigenFailure> = (record, event) => {
  const { session } = record;
  if (session.phase !== "refreshing") {
    return Result.fail(failure("Conflict"));
  }
  const attempt = {
    previousExpiry: session.expiresAt,
    startedAt: event.startedAt,
    trigger: event.trigger,
  };
  if (event.type === "failed") {
    if (event.error.requestNotSent === true) {
      return Result.succeed({
        alarmAt: event.now + refreshMarginMs,
        record: { ...record, session: { ...session, phase: "ready" } },
      });
    }
    const failed: Renewal = {
      ...attempt,
      newExpiry: null,
      result: "reauthentication_required",
    };
    return Result.succeed(revoke({ ...record, renewals: [...record.renewals, failed].slice(-5) }));
  }
  if (event.expiresAt <= event.now) {
    return Result.succeed(revoke(record));
  }
  const renewal: Renewal = {
    ...attempt,
    newExpiry: event.expiresAt,
    result: "renewed",
  };
  return Result.succeed({
    alarmAt:
      event.startedAt +
      Math.min(refreshMarginMs, Math.floor((event.expiresAt - event.startedAt) / 2)),
    record: {
      renewals: [...record.renewals, renewal].slice(-5),
      session: {
        ...session,
        expiresAt: event.expiresAt,
        phase: "ready",
        secret: event.secret,
      },
      successfulRenewals: record.successfulRenewals + 1,
    },
  });
};

export const transitionRenewal: (
  record: SessionRecord,
  event: RenewalEvent,
) => Result.Result<Commit, SigenFailure> = (record, event) => {
  const { session } = record;
  switch (event.type) {
    case "invalidate": {
      return Result.succeed(revoke(record));
    }
    case "start": {
      if (session.phase !== "ready") {
        return Result.fail(failure("AuthenticationRequired"));
      }
      return Result.succeed({
        alarmAt: event.now + refreshMarginMs,
        record: { ...record, session: { ...session, phase: "refreshing" } },
      });
    }
    case "renewed":
    case "failed": {
      return completedRenewal(record, event);
    }
    case "verified": {
      const last = record.renewals.at(-1);
      if (session.phase !== "ready" || !last || !pendingVerification(session, last)) {
        return Result.fail(failure("Conflict"));
      }
      const { verification } = event;
      const verified = {
        ...record,
        renewals: [...record.renewals.slice(0, -1), { ...last, verification }],
      };
      return Result.succeed(
        verification.stationFailure === "AuthenticationRequired" ||
          verification.energyFlowFailure === "AuthenticationRequired"
          ? revoke(verified)
          : { alarmAt: session.expiresAt - refreshMarginMs, record: verified },
      );
    }
    default: {
      return absurd<never>(event);
    }
  }
};

export const readRecovery = (reason: SigenFailure["reason"], alreadyRenewed: boolean) => {
  if (reason !== "AuthenticationRequired") {
    return "propagate";
  }
  return alreadyRenewed ? "invalidate" : "renew";
};

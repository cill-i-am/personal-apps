import { Clock, Effect, Result, Schema, Semaphore } from "effect";

import { Timestamp, failure } from "./model.js";
import type { SigenFailure } from "./model.js";

export const RequestBudgetStateSchema = Schema.Struct({
  blockedUntil: Timestamp,
  pending: Schema.optionalKey(Schema.Literal(true)),
  reservations: Schema.Array(Timestamp).check(Schema.isMaxLength(30)),
});
export type RequestBudgetState = typeof RequestBudgetStateSchema.Type;
export { RequestBudgetStateSchema as RequestBudgetState };
export interface RequestBudget {
  readonly beforeRequest: Effect.Effect<void, SigenFailure>;
  readonly rateLimited: (retryAfter?: string) => Effect.Effect<void, SigenFailure>;
}
export interface RequestBudgetStorage {
  readonly read: Effect.Effect<RequestBudgetState, SigenFailure>;
  readonly write: (state: RequestBudgetState) => Effect.Effect<void, SigenFailure>;
}
export const emptyRequestBudget: RequestBudgetState = {
  blockedUntil: 0,
  reservations: [],
};

export type BudgetEvent =
  | { type: "reserve" }
  | { type: "rateLimited"; retryAfter: string | undefined };

export interface BudgetReservation {
  readonly state: RequestBudgetState;
  readonly wait: number;
}

const providerDeadline = (now: number, retryAfter: string | undefined) => {
  if (retryAfter === undefined) {
    return 0;
  }
  const deadline = /^\d+(?:\.\d+)?$/u.test(retryAfter)
    ? now + Number(retryAfter) * 1000
    : Date.parse(retryAfter);
  return Number.isSafeInteger(deadline) ? deadline : 0;
};

export const transitionBudget: (
  state: RequestBudgetState,
  event: BudgetEvent,
  now: number,
) => Result.Result<BudgetReservation, SigenFailure> = (state, event, now) => {
  if (event.type === "rateLimited") {
    return Result.succeed({
      state: {
        ...state,
        blockedUntil: Math.max(
          state.blockedUntil,
          now + 60_000,
          providerDeadline(now, event.retryAfter),
        ),
      },
      wait: 0,
    });
  }
  const recent = state.reservations.filter((at) => at > now - 60_000);
  if (state.blockedUntil > now || recent.length >= 30) {
    return Result.fail(failure("RateLimited"));
  }
  const last = recent.at(-1) ?? now - 400;
  const reservedAt = Math.max(now, last + 400);
  return Result.succeed({
    state: {
      blockedUntil: state.blockedUntil,
      reservations: [...recent, reservedAt],
    },
    wait: reservedAt - now,
  });
};

type Admission =
  | { readonly phase: "cooldown"; readonly state: RequestBudgetState }
  | {
      readonly phase: "reserved";
      readonly state: RequestBudgetState & { readonly pending: true };
      readonly due: number;
    };

const transitionAdmission: (
  stored: RequestBudgetState,
  event: BudgetEvent,
  now: number,
  admittedAt: number,
) => Result.Result<Admission, SigenFailure> = (
  { blockedUntil, pending, reservations },
  event,
  now,
  admittedAt,
) => {
  const last = reservations.at(-1);
  const settled =
    pending && last !== undefined
      ? [...reservations.slice(0, -1), Math.max(last, admittedAt)]
      : reservations;
  return Result.map(
    transitionBudget({ blockedUntil, reservations: settled }, event, now),
    ({ state, wait }) =>
      (event.type === "rateLimited"
        ? { phase: "cooldown", state }
        : {
            due: now + wait,
            phase: "reserved",
            state: { ...state, pending: true },
          }) satisfies Admission,
  );
};

/** One budget per provider account, shared by auth, reads and commands. Reservations survive interruption and restart. */
export const makeRequestBudget = (storage: RequestBudgetStorage) =>
  Effect.gen(function* requestBudget() {
    const lock = yield* Semaphore.make(1);
    let admittedAt = yield* Clock.currentTimeMillis;
    const apply = (event: BudgetEvent) =>
      lock.withPermit(
        Effect.gen(function* commitBudget() {
          const stored = yield* storage.read;
          const now = yield* Clock.currentTimeMillis;
          const next = yield* Effect.fromResult(
            transitionAdmission(stored, event, now, admittedAt),
          );
          yield* storage.write(next.state);
          if (next.phase === "cooldown") {
            return;
          }
          const remaining = next.due - (yield* Clock.currentTimeMillis);
          if (remaining > 0) {
            yield* Effect.sleep(remaining);
          }
          admittedAt = yield* Clock.currentTimeMillis;
        }),
      );
    return {
      beforeRequest: apply({ type: "reserve" }),
      rateLimited: (retryAfter?: string) => apply({ type: "rateLimited", retryAfter }),
    } satisfies RequestBudget;
  });

import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { Clock, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { failure } from "./model.js";
import {
  emptyRequestBudget,
  makeRequestBudget,
  RequestBudgetStateSchema,
} from "./request-budget.js";
import type { RequestBudgetState } from "./request-budget.js";

const action = gen.constantFrom("request", "restart", "fail", "backoff", "extend", "minute");

propTest(
  "admission survives slow storage, reconstruction and failed writes",
  { seed: 170_421, maxRuns: 60, failureDir: "none" },
  property(gen.array(action, { minLength: 1, maxLength: 10 }), async (steps) => {
    await Effect.runPromise(
      Effect.gen(function* admissionTrace() {
        let saved = emptyRequestBudget;
        let refuse = false;
        const storage = {
          read: Effect.sync(() => Schema.decodeUnknownSync(RequestBudgetStateSchema)(saved)),
          write: (state: RequestBudgetState) =>
            Effect.gen(function* persist() {
              if (refuse) {
                yield* failure("StorageUnavailable");
              }
              if (saved === emptyRequestBudget) {
                yield* TestClock.adjust(900);
              }
              saved = state;
            }),
        };
        let budget = yield* makeRequestBudget(storage);
        yield* budget.beforeRequest;
        let earliest = 900 + 400;
        let pending = true;
        let deadline = 0;
        for (const step of steps) {
          const before = saved;
          const now = yield* Clock.currentTimeMillis;
          if (step === "minute") {
            yield* TestClock.adjust(60_000);
          } else if (step === "restart") {
            budget = yield* makeRequestBudget(storage);
            if (pending) {
              earliest = now + 400;
            }
          } else if (step === "backoff" || step === "extend") {
            const seconds = step === "extend" ? 120 : 60;
            yield* budget.rateLimited(String(seconds));
            deadline = Math.max(deadline, now + seconds * 1000);
            expect(saved.pending).toBeUndefined();
            expect(saved.reservations.at(-1)).toBe(
              pending ? earliest - 400 : before.reservations.at(-1),
            );
            pending = false;
          } else {
            refuse = step === "fail";
            const result = yield* Effect.forkChild(
              Effect.result(Effect.andThen(budget.beforeRequest, Clock.currentTimeMillis)),
            );
            yield* TestClock.adjust(400);
            const outcome = yield* Fiber.join(result);
            if (now < deadline || refuse) {
              expect(outcome).toMatchObject({
                failure: { reason: now < deadline ? "RateLimited" : "StorageUnavailable" },
              });
              expect(saved).toEqual(before);
            } else {
              const admitted = Math.max(now, earliest);
              expect(outcome).toMatchObject({ success: admitted });
              expect(saved.pending).toBe(true);
              expect(saved.reservations.at(-1)).toBe(admitted);
              earliest = admitted + 400;
              pending = true;
            }
            refuse = false;
          }
          expect(saved.blockedUntil).toBe(deadline);
        }
      }).pipe(Effect.provide(TestClock.layer())),
    );
  }),
);

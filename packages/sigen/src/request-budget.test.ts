import { Clock, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";

import { failure } from "./model.js";
import {
  RequestBudgetStateSchema,
  emptyRequestBudget,
  makeRequestBudget,
  transitionBudget,
} from "./request-budget.js";
import type { RequestBudgetState } from "./request-budget.js";

const memoryStorage = () => {
  let state = emptyRequestBudget;
  return {
    read: Effect.sync(() => Schema.decodeUnknownSync(RequestBudgetStateSchema)(state)),
    write: (next: RequestBudgetState) =>
      Effect.sync(() => {
        state = next;
      }),
  };
};

describe("account provider budget", () => {
  it("keeps the longest provider deadline and admits exactly at its boundary", () => {
    const blocked = { blockedUntil: 240_000, reservations: [20_000] };
    expect(
      transitionBudget(blocked, { type: "rateLimited", retryAfter: "invalid" }, 100_000),
    ).toMatchObject({
      success: { state: blocked, wait: 0 },
    });
    expect(transitionBudget(blocked, { type: "reserve" }, 239_999)).toMatchObject({
      failure: { reason: "RateLimited" },
    });
    expect(transitionBudget(blocked, { type: "reserve" }, 240_000)).toMatchObject({
      success: { state: { reservations: [240_000] }, wait: 0 },
    });
    expect(blocked.reservations).toEqual([20_000]);
  });

  it("reserves spacing before any wait and expires the oldest slot at one minute", () => {
    const full = {
      blockedUntil: 0,
      reservations: Array.from({ length: 30 }, (_, i) => 100_000 + i * 400),
    };
    expect(transitionBudget(full, { type: "reserve" }, 159_999)).toMatchObject({
      failure: { reason: "RateLimited" },
    });
    expect(transitionBudget(full, { type: "reserve" }, 160_000)).toMatchObject({
      success: {
        state: { reservations: [...full.reservations.slice(1), 160_000] },
        wait: 0,
      },
    });
    expect(
      transitionBudget({ blockedUntil: 0, reservations: [1000] }, { type: "reserve" }, 1100),
    ).toMatchObject({
      success: { state: { reservations: [1000, 1400] }, wait: 300 },
    });
  });

  it("expires the slow first admission one minute after it completes, across restart", async () => {
    await Effect.runPromise(
      Effect.gen(function* slowStore() {
        const storage = memoryStorage();
        const budget = yield* makeRequestBudget({
          read: storage.read,
          write: (next) =>
            next.reservations.length === 1
              ? Effect.andThen(TestClock.adjust(900), storage.write(next))
              : storage.write(next),
        });
        for (let index = 0; index < 30; index += 1) {
          yield* budget.beforeRequest;
          yield* TestClock.adjust(500);
        }
        const restored = yield* makeRequestBudget(storage);
        yield* TestClock.setTime(60_899);
        expect(yield* Effect.result(restored.beforeRequest)).toMatchObject({
          failure: { reason: "RateLimited" },
        });
        yield* TestClock.adjust(1);
        yield* restored.beforeRequest;
        expect((yield* storage.read).reservations).toHaveLength(30);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  it("retains a reservation interrupted during spacing", async () => {
    await Effect.runPromise(
      Effect.gen(function* interruptWait() {
        const storage = memoryStorage();
        const budget = yield* makeRequestBudget(storage);
        yield* budget.beforeRequest;
        const waiting = yield* Effect.forkChild(budget.beforeRequest);
        yield* TestClock.adjust(100);
        yield* Fiber.interrupt(waiting);
        expect((yield* storage.read).reservations).toEqual([0, 400]);
        const restored = yield* makeRequestBudget(storage);
        const next = yield* Effect.forkChild(restored.beforeRequest);
        yield* TestClock.adjust(700);
        yield* Fiber.join(next);
        expect((yield* storage.read).reservations).toEqual([0, 400, 800]);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  it("keeps the rolling budget and provider backoff across client reconstruction", async () => {
    await Effect.runPromise(
      Effect.gen(function* verifyBudget() {
        yield* TestClock.setTime(100_000);
        const storage = memoryStorage();
        const first = yield* makeRequestBudget(storage);
        for (let i = 0; i < 30; i += 1) {
          yield* first.beforeRequest;
          yield* TestClock.adjust(500);
        }
        const restored = yield* makeRequestBudget(storage);
        expect(yield* restored.beforeRequest.pipe(Effect.result)).toMatchObject({
          _tag: "Failure",
          failure: { reason: "RateLimited" },
        });
        yield* TestClock.adjust(60_000);
        yield* restored.beforeRequest;
        yield* restored.rateLimited();
        const blockedUntil = (yield* Clock.currentTimeMillis) + 60_000;
        expect((yield* storage.read).blockedUntil).toBe(blockedUntil);
        const restarted = yield* makeRequestBudget(storage);
        expect(yield* restarted.beforeRequest.pipe(Effect.result)).toMatchObject({
          _tag: "Failure",
          failure: { reason: "RateLimited" },
        });
        yield* TestClock.adjust(60_000);
        yield* restarted.beforeRequest;
        expect((yield* storage.read).reservations).toHaveLength(1);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });
  it.each(["120", "Thu, 01 Jan 1970 00:03:40 GMT"])(
    "honors provider Retry-After %s across reconstruction",
    async (retryAfter) => {
      await Effect.runPromise(
        Effect.gen(function* providerDeadline() {
          yield* TestClock.setTime(100_000);
          const storage = memoryStorage();
          const budget = yield* makeRequestBudget(storage);
          yield* budget.rateLimited(retryAfter);
          expect((yield* storage.read).blockedUntil).toBe(220_000);
          yield* TestClock.adjust(60_000);
          const restored = yield* makeRequestBudget(storage);
          expect(yield* restored.beforeRequest.pipe(Effect.result)).toMatchObject({
            failure: { reason: "RateLimited" },
          });
          yield* TestClock.adjust(60_000);
          yield* restored.beforeRequest;
        }).pipe(Effect.provide(TestClock.layer())),
      );
    },
  );
  it("refuses dispatch if accounting cannot be persisted", async () => {
    const budget = await Effect.runPromise(
      makeRequestBudget({
        read: Effect.succeed(emptyRequestBudget),
        write: () => Effect.fail(failure("StorageUnavailable")),
      }),
    );
    expect(await Effect.runPromise(budget.beforeRequest.pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { reason: "StorageUnavailable" },
    });
  });
});

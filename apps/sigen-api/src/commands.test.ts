import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import type { SigenFailure } from "@personal/sigen";
import { ControlOperation, EnabledOperations, StationId, failure } from "@personal/sigen";
import { ControlChange, ControlSnapshot } from "@personal/sigen/controls";
import type { Command } from "@personal/sigen/controls";
import { Effect, Redacted, Schema, Semaphore } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, expectTypeOf, it } from "vitest";

import { transitionCommand } from "./command-machine.js";
import { makeCommands } from "./commands.js";
import type { CommandBook, CommandConnection } from "./commands.js";

const stationId = Schema.decodeUnknownSync(StationId)("12345");
const solar = (watts: number) =>
  Schema.decodeUnknownSync(ControlSnapshot)({
    kind: "solar",
    settings: {
      fetchedAt: Date.now(),
      powerLimit: { kind: "limited", watts },
      stationId,
    },
  });
const change = Schema.decodeUnknownSync(ControlChange)({
  limit: { kind: "limited", watts: 2000 },
  operation: "set_solar_power_limit",
});
const run = async <A, E>(effect: Effect.Effect<A, E>) => await Effect.runPromise(effect);
const approvedInput = (command: Command, mode: "once" | "always" = "once") => ({
  change: command.review.change,
  commandId: command.review.commandId,
  current: command.review.current,
  mode,
  reviewFingerprint: command.review.reviewFingerprint,
  stationId,
});
const identity = (command: Command) => ({
  commandId: command.review.commandId,
  stationId,
});
const fixture = async (enabled = true) => {
  let book: CommandBook | null = null;
  let snapshot = solar(3000);
  let currentConnection = "first-enrollment";
  const lock = await run(Semaphore.make(1));
  const connection: CommandConnection<never> = {
    run: (id, op) =>
      lock.withPermits(1)(
        id === stationId
          ? Effect.suspend(() => op(Redacted.make("synthetic"), currentConnection))
          : Effect.fail(failure("PermissionDenied")),
      ),
  };
  let dispatchOutcome: "accepted" | "ambiguous" | "interrupt" = "accepted";
  let dispatches = 0;
  const dispatchControl = () => {
    dispatches += 1;
    const outcomes: Record<typeof dispatchOutcome, Effect.Effect<void, SigenFailure>> = {
      accepted: Effect.sync(() => {
        snapshot = solar(2000);
      }),
      ambiguous: Effect.fail(failure("UpstreamUnavailable")),
      interrupt: Effect.interrupt,
    };
    return outcomes[dispatchOutcome];
  };
  const storage = {
    read: Effect.sync(() => book),
    write: (value: CommandBook) =>
      Effect.sync(() => {
        book = structuredClone(value);
      }),
  };
  const client = {
    dispatchControl,
    inspectControl: () => Effect.sync(() => snapshot),
    validateControl: () => Effect.void,
  };
  const make = (
    operations: readonly ControlOperation[] = enabled ? ControlOperation.literals : [],
  ) => makeCommands(storage, connection, client, operations);
  const service = make();
  return {
    book: () => book,
    client,
    dispatches: () => dispatches,
    make,
    prepare: async () =>
      await run(
        service.prepareCommand({
          change,
          commandId: crypto.randomUUID(),
          stationId,
        }),
      ),
    reconnect: () => {
      currentConnection = crypto.randomUUID();
    },
    service,
    setDispatchOutcome: (outcome: typeof dispatchOutcome) => {
      dispatchOutcome = outcome;
    },
    setBook: (value: CommandBook) => {
      book = value;
    },
    setSnapshot: (watts: number) => {
      snapshot = solar(watts);
    },
  };
};

describe("durable physical commands", () => {
  it("rejects out-of-order receipts, readbacks and approval escalation without mutating review", async () => {
    const f = await fixture();
    const prepared = await f.prepare();
    const before = structuredClone(prepared);
    const now = prepared.review.preparedAt;
    expect(transitionCommand(prepared, { type: "accepted" })).toMatchObject({
      failure: { reason: "Conflict" },
    });
    expect(
      transitionCommand(prepared, {
        type: "observed",
        now,
        current: solar(2000),
      }),
    ).toMatchObject({ failure: { reason: "Conflict" } });
    expect(
      transitionCommand(prepared, {
        type: "validated",
        now,
        current: prepared.review.current,
      }),
    ).toMatchObject({ failure: { reason: "ApprovalRequired" } });
    expect(
      transitionCommand(prepared, {
        type: "approve",
        input: approvedInput(prepared, "once"),
        now,
        approval: { kind: "grant", grantId: crypto.randomUUID() },
      }),
    ).toMatchObject({ failure: { reason: "Conflict" } });
    expect(prepared).toEqual(before);
    expect(f.dispatches()).toBe(0);
  });

  it("requires explicit operation enablement even for an approved command and preserves existing receipts", async () => {
    const f = await fixture();
    const command = await f.prepare();
    await run(f.service.approveCommand(approvedInput(command, "once")));
    const restricted = f.make(["set_backup_reserve"]);
    expect(
      await run(restricted.executeCommand(identity(command)).pipe(Effect.result)),
    ).toMatchObject({ failure: { reason: "UnsupportedCapability" } });
    expect(f.dispatches()).toBe(0);
    expect(await run(f.service.executeCommand(identity(command)))).toMatchObject({
      phase: { status: "verified" },
    });
    expect(await run(restricted.executeCommand(identity(command)))).toMatchObject({
      phase: { status: "verified" },
    });
    expect(f.dispatches()).toBe(1);
  });
  it("validates operation configuration without enabling unknown or duplicate entries", () => {
    expectTypeOf<ControlOperation>().toEqualTypeOf<ControlChange["operation"]>();
    expect(Schema.is(EnabledOperations)([])).toBe(true);
    expect(Schema.is(EnabledOperations)(["set_backup_reserve"])).toBe(true);
    expect(Schema.is(EnabledOperations)(["set_backup_reserve", "set_backup_reserve"])).toBe(false);
    expect(Schema.is(EnabledOperations)(["set_backup_reserv"])).toBe(false);
  });

  it("requires approval, binds its displayed values, survives reconstruction, and dispatches once under concurrency", async () => {
    const f = await fixture();
    const prepared = await f.prepare();
    expect(
      await run(f.service.executeCommand(identity(prepared)).pipe(Effect.result)),
    ).toMatchObject({ failure: { reason: "ApprovalRequired" } });
    expect(
      await run(
        f.service
          .approveCommand({
            ...approvedInput(prepared),
            change: {
              limit: { kind: "unlimited" },
              operation: "set_solar_power_limit",
            },
          })
          .pipe(Effect.result),
      ),
    ).toMatchObject({ failure: { reason: "Conflict" } });
    await run(f.service.approveCommand(approvedInput(prepared)));
    const restored = f.make();
    const results = await Promise.all([
      run(restored.executeCommand(identity(prepared))),
      run(restored.executeCommand(identity(prepared))),
    ]);
    expect(results.map((item) => item.phase.status)).toEqual(["verified", "verified"]);
    expect(f.dispatches()).toBe(1);
    expect(
      await run(restored.approveCommand(approvedInput(prepared)).pipe(Effect.result)),
    ).toMatchObject({ failure: { reason: "Conflict" } });
  });
  it("scopes smart-load always approval to both stable key and path and revokes queued permissions", async () => {
    const f = await fixture();
    const prepare = async (loadKey: string, loadPath: number) =>
      await run(
        f.service.prepareCommand({
          change: {
            enabled: true,
            loadKey,
            loadPath,
            operation: "set_smart_load_switch",
          },
          commandId: crypto.randomUUID(),
          stationId,
        }),
      );
    const first = await prepare("load-a", 1);
    await run(f.service.approveCommand(approvedInput(first, "always")));
    const same = await prepare("load-a", 1);
    expect(same.phase.status).toBe("approved");
    const otherKey = await prepare("load-b", 1);
    expect(otherKey.phase.status).toBe("prepared");
    const otherPath = await prepare("load-a", 2);
    expect(otherPath.phase.status).toBe("prepared");
    const { grants } = await run(f.service.approvalGrants(stationId));
    const [grant] = grants;
    if (grant === undefined) {
      throw new Error("Expected grant");
    }
    expect(grant.scope).toEqual({
      loadKey: "load-a",
      loadPath: 1,
      operation: "set_smart_load_switch",
      stationId,
    });
    await run(f.service.revokeApproval({ grantId: grant.grantId, stationId }));
    expect(await run(f.service.executeCommand(identity(same)).pipe(Effect.result))).toMatchObject({
      failure: { reason: "ApprovalRequired" },
    });
    expect(f.dispatches()).toBe(0);
  });
  it("remembers only the chosen operation and station, revokes queued grant approvals, and clears grants across reenrollment", async () => {
    const f = await fixture();
    const first = await f.prepare();
    await run(f.service.approveCommand(approvedInput(first, "always")));
    const second = await f.prepare();
    expect(second.phase.status).toBe("approved");
    const different = await run(
      f.service.prepareCommand({
        change: { operation: "set_backup_reserve", reservePercent: 30 },
        commandId: crypto.randomUUID(),
        stationId,
      }),
    );
    expect(different.phase.status).toBe("prepared");
    const grants = await run(f.service.approvalGrants(stationId));
    const [grant] = grants.grants;
    if (!grant) {
      throw new Error("Expected grant");
    }
    await run(f.service.revokeApproval({ grantId: grant.grantId, stationId }));
    expect(await run(f.service.executeCommand(identity(second)).pipe(Effect.result))).toMatchObject(
      { failure: { reason: "ApprovalRequired" } },
    );
    await run(f.service.approveCommand(approvedInput(first, "always")));
    f.reconnect();
    expect(await run(f.service.approvalGrants(stationId))).toEqual({
      grants: [],
    });
    expect(await run(f.service.getCommand(identity(first)))).toMatchObject({
      phase: { reason: "AuthenticationRequired", status: "rejected" },
    });
    expect(f.dispatches()).toBe(0);
  });
  it("rejects expired and conflicting commands before submission, without treating changing fetch time as a conflict", async () => {
    const f = await fixture();
    const first = await f.prepare();
    await run(f.service.approveCommand(approvedInput(first)));
    f.setSnapshot(2500);
    expect(await run(f.service.executeCommand(identity(first)))).toMatchObject({
      phase: { reason: "Conflict", status: "rejected" },
    });
    const second = await f.prepare();
    await run(f.service.approveCommand(approvedInput(second)));
    const book = f.book();
    if (!book) {
      throw new Error("Expected book");
    }
    f.setBook({
      ...book,
      commands: book.commands.map((item) => ({
        ...item,
        review: { ...item.review, expiresAt: 0 },
      })),
    });
    expect(await run(f.service.executeCommand(identity(second)))).toMatchObject({
      phase: { reason: "Conflict", status: "rejected" },
    });
    expect(f.dispatches()).toBe(0);
  });
  it("rechecks expiry after provider validation immediately before dispatch", async () => {
    const f = await fixture();
    const prepared = await f.prepare();
    await run(f.service.approveCommand(approvedInput(prepared)));
    f.client.validateControl = () => TestClock.setTime(prepared.review.expiresAt + 1);
    await run(
      Effect.gen(function* expiresDuringValidation() {
        yield* TestClock.setTime(prepared.review.preparedAt);
        expect(yield* f.service.executeCommand(identity(prepared))).toMatchObject({
          phase: { reason: "Conflict", status: "rejected" },
        });
        expect(f.dispatches()).toBe(0);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });
  it("never retries a possibly submitted write and reconciles after a lost response", async () => {
    const f = await fixture();
    const prepared = await f.prepare();
    await run(f.service.approveCommand(approvedInput(prepared)));
    f.setDispatchOutcome("ambiguous");
    expect(await run(f.service.executeCommand(identity(prepared)))).toMatchObject({
      phase: { status: "outcome_unknown" },
    });
    expect(await run(f.make().executeCommand(identity(prepared)))).toMatchObject({
      phase: { status: "outcome_unknown" },
    });
    f.setSnapshot(2000);
    expect(await run(f.make().executeCommand(identity(prepared)))).toMatchObject({
      phase: { status: "verified" },
    });
    expect(f.dispatches()).toBe(1);
  });
  it("retains ambiguous receipts and one-use IDs through reenrollment while discarding permissions", async () => {
    const f = await fixture();
    const prepared = await f.prepare();
    await run(f.service.approveCommand(approvedInput(prepared, "always")));
    f.setDispatchOutcome("ambiguous");
    await run(f.service.executeCommand(identity(prepared)));
    f.reconnect();
    expect(await run(f.service.approvalGrants(stationId))).toEqual({
      grants: [],
    });
    expect(await run(f.service.getCommand(identity(prepared)))).toMatchObject({
      phase: { status: "outcome_unknown" },
    });
    const another = await f.prepare();
    expect(another.phase.status).toBe("prepared");
    expect(await run(f.service.prepareCommand({ change, ...identity(prepared) }))).toMatchObject({
      phase: { status: "outcome_unknown" },
    });
    f.setSnapshot(2000);
    expect(await run(f.make().executeCommand(identity(prepared)))).toMatchObject({
      phase: { status: "verified" },
    });
    expect(f.dispatches()).toBe(1);
  });
  it("preserves a dispatch marker through interruption and performs only reconciliation on restart", async () => {
    const f = await fixture();
    const prepared = await f.prepare();
    await run(f.service.approveCommand(approvedInput(prepared)));
    f.setDispatchOutcome("interrupt");
    await expect(run(f.service.executeCommand(identity(prepared)))).rejects.toBeDefined();
    expect(f.book()?.commands[0]?.phase.status).toBe("dispatching");
    await run(f.make().executeCommand(identity(prepared)));
    expect(f.dispatches()).toBe(1);
  });
  it("returns the saved preparation for repeat IDs, rejects altered IDs, and respects the disable switch", async () => {
    const f = await fixture(false);
    const prepared = await f.prepare();
    expect(await run(f.service.prepareCommand({ change, ...identity(prepared) }))).toEqual(
      prepared,
    );
    expect(
      await run(
        f.service
          .prepareCommand({
            ...identity(prepared),
            change: { operation: "set_backup_reserve", reservePercent: 30 },
          })
          .pipe(Effect.result),
      ),
    ).toMatchObject({ failure: { reason: "Conflict" } });
    await run(f.service.approveCommand(approvedInput(prepared)));
    expect(
      await run(f.service.executeCommand(identity(prepared)).pipe(Effect.result)),
    ).toMatchObject({ failure: { reason: "UnsupportedCapability" } });
    expect(f.dispatches()).toBe(0);
  });
});

const bookAction = gen.constantFrom("replace", "revoke", "reuse", "restart");

propTest(
  "grant replacement cannot revive queued approvals or erase ambiguous receipts",
  { seed: 170_422, maxRuns: 40, failureDir: "none" },
  property(gen.array(bookAction, { minLength: 1, maxLength: 6 }), async (steps) => {
    const f = await fixture();
    const first = await f.prepare();
    await run(f.service.approveCommand(approvedInput(first, "always")));
    f.setDispatchOutcome("ambiguous");
    const receipt = await run(f.service.executeCommand(identity(first)));
    expect(receipt.phase.status).toBe("outcome_unknown");
    await run(
      Effect.gen(function* grantTrace() {
        for (const step of steps) {
          const service = f.make();
          const queued = yield* service.prepareCommand({
            change,
            commandId: crypto.randomUUID(),
            stationId,
          });
          if (queued.phase.status !== "approved" || queued.phase.approval.kind !== "grant") {
            throw new Error("Expected a queued grant approval");
          }
          const { grantId } = queued.phase.approval;
          if (step === "replace" || step === "revoke") {
            if (step === "replace") {
              f.reconnect();
            } else {
              yield* service.revokeApproval({ grantId, stationId });
            }
            expect(yield* service.approvalGrants(stationId)).toEqual({ grants: [] });
            const fresh = yield* service.prepareCommand({
              change,
              commandId: crypto.randomUUID(),
              stationId,
            });
            expect(fresh.phase.status).toBe("prepared");
            yield* service.approveCommand(approvedInput(fresh, "always"));
            const result = yield* Effect.result(f.make().executeCommand(identity(queued)));
            if (step === "replace") {
              expect(result).toMatchObject({
                success: { phase: { status: "rejected", reason: "AuthenticationRequired" } },
              });
            } else {
              expect(result).toMatchObject({ failure: { reason: "ApprovalRequired" } });
            }
          } else {
            if (step === "reuse") {
              yield* service.approveCommand(approvedInput(queued, "always"));
            }
            expect(yield* f.make().approvalGrants(stationId)).toMatchObject({
              grants: [{ grantId }],
            });
          }
          expect(yield* f.make().getCommand(identity(first))).toEqual(receipt);
          expect(f.dispatches()).toBe(1);
        }
      }),
    );
  }),
);

const preparationAction = gen.constantFrom("replay", "change", "new", "replace");
propTest(
  "full command history rejects new IDs but replays saved reviews without provider work",
  { seed: 170_424, maxRuns: 24, failureDir: "none" },
  property(gen.array(preparationAction, { minLength: 1, maxLength: 5 }), async (steps) => {
    const f = await fixture();
    const prepared = await f.prepare();
    const initial = f.book();
    if (!initial) {
      throw new Error("Missing saved preparation");
    }
    const full = {
      ...initial,
      commands: [
        prepared,
        ...Array.from({ length: 255 }, () => ({
          ...prepared,
          review: { ...prepared.review, commandId: crypto.randomUUID() },
        })),
      ],
    };
    f.setBook(full);
    let replaced = false;
    f.client.inspectControl = () => Effect.die("Unexpected inspection");
    await run(
      Effect.gen(function* prepareHistory() {
        for (const step of steps) {
          if (step === "replace") {
            f.reconnect();
            replaced = true;
          }
          const result = yield* Effect.result(
            f.make().prepareCommand({
              stationId,
              commandId: step === "new" ? crypto.randomUUID() : prepared.review.commandId,
              change:
                step === "change"
                  ? { operation: "set_backup_reserve", reservePercent: 30 }
                  : change,
            }),
          );
          if (step === "change" || step === "new") {
            expect(result).toMatchObject({
              failure: { reason: step === "new" ? "RateLimited" : "Conflict" },
            });
          } else {
            expect(result).toMatchObject({
              success: {
                review: prepared.review,
                phase: replaced
                  ? { status: "rejected", reason: "AuthenticationRequired" }
                  : prepared.phase,
              },
            });
          }
          expect(f.book()).toBe(full);
          expect(f.dispatches()).toBe(0);
        }
      }),
    );
  }),
);

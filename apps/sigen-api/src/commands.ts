import { failure } from "@personal/sigen";
import type {
  ActiveProfileLimitScope,
  ControlOperation,
  SigenFailure,
  StationId,
} from "@personal/sigen";
import type { SigenClient } from "@personal/sigen/client";
import type {
  ApproveCommandInput,
  CommandInput,
  PrepareCommandInput,
  RevokeApprovalInput,
} from "@personal/sigen/controls";
import {
  ApprovalGrant,
  activeProfileLimitScope,
  approvalScope,
  Command,
} from "@personal/sigen/controls";
import { Clock, Effect, Result, Schema, absurd } from "effect";
import type { Redacted } from "effect";

import { invalidateApproval, planExecution, transitionCommand } from "./command-machine.js";

const CommandBookSchema = Schema.Struct({
  commands: Schema.Array(Command).check(Schema.isMaxLength(256)),
  connectionId: Schema.String,
  grants: Schema.Array(ApprovalGrant).check(Schema.isMaxLength(32)),
});
export type CommandBook = typeof CommandBookSchema.Type;
export { CommandBookSchema as CommandBook };
export interface CommandStorage<R> {
  readonly read: Effect.Effect<CommandBook | null, SigenFailure, R>;
  readonly write: (book: CommandBook) => Effect.Effect<void, SigenFailure, R>;
}
export interface CommandConnection<R> {
  readonly run: <A>(
    stationId: StationId,
    operation: (
      token: Redacted.Redacted,
      connectionId: string,
    ) => Effect.Effect<A, SigenFailure, R>,
  ) => Effect.Effect<A, SigenFailure, R>;
}
const fingerprint = (value: Omit<Command["review"], "reviewFingerprint">) =>
  Effect.tryPromise({
    catch: () => failure("StorageUnavailable"),
    try: async () => {
      const bytes = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify(value)),
      );
      return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    },
  });

const find = (book: CommandBook, input: typeof CommandInput.Type) => {
  const command = book.commands.find(
    (item) =>
      item.review.commandId === input.commandId && item.review.stationId === input.stationId,
  );
  return command === undefined ? Effect.fail(failure("InvalidInput")) : Effect.succeed(command);
};
const activeGrant = (book: CommandBook, command: Command) =>
  book.grants.find(
    (grant) =>
      grant.scope.stationId === command.review.stationId &&
      JSON.stringify(grant.scope) ===
        JSON.stringify(approvalScope(command.review.stationId, command.review.change)),
  );

type Preparation = { type: "replay"; command: Command } | { type: "inspect" };

const planPreparation: (
  book: CommandBook,
  input: typeof PrepareCommandInput.Type,
) => Result.Result<Preparation, SigenFailure> = (book, input) => {
  const existing = book.commands.find((item) => item.review.commandId === input.commandId);
  if (existing !== undefined) {
    if (
      existing.review.stationId !== input.stationId ||
      JSON.stringify(existing.review.change) !== JSON.stringify(input.change)
    ) {
      return Result.fail(failure("Conflict"));
    }
    return Result.succeed({ type: "replay", command: existing });
  }
  return book.commands.length >= 256
    ? Result.fail(failure("RateLimited"))
    : Result.succeed({ type: "inspect" });
};

const prepareReviewed: (book: CommandBook, review: Command["review"]) => Command = (
  book,
  review,
) => {
  const command: Command = { phase: { status: "prepared" }, review };
  const grant = activeGrant(book, command);
  return grant === undefined
    ? command
    : {
        ...command,
        phase: { approval: { grantId: grant.grantId, kind: "grant" }, status: "approved" },
      };
};

type BookEvent =
  | { type: "connect"; book: CommandBook | null; connectionId: string }
  | { type: "remember"; book: CommandBook; grant: typeof ApprovalGrant.Type }
  | { type: "revoke"; book: CommandBook; input: typeof RevokeApprovalInput.Type };

const transitionBook: (event: BookEvent) => Result.Result<CommandBook, SigenFailure> = (event) => {
  switch (event.type) {
    case "connect": {
      const { book, connectionId } = event;
      return Result.succeed(
        book?.connectionId === connectionId
          ? book
          : {
              commands: (book?.commands ?? []).map(invalidateApproval),
              connectionId,
              grants: [],
            },
      );
    }
    case "remember": {
      const { book, grant } = event;
      const grants = [...book.grants.filter((item) => item.grantId !== grant.grantId), grant];
      return grants.length > 32
        ? Result.fail(failure("RateLimited"))
        : Result.succeed({ ...book, grants });
    }
    case "revoke": {
      const { book, input } = event;
      const grants = book.grants.filter(
        (grant) => !(grant.grantId === input.grantId && grant.scope.stationId === input.stationId),
      );
      return Result.succeed({ ...book, grants });
    }
    default: {
      return absurd<never>(event);
    }
  }
};

/** All operations run under the account session lock. A saved dispatch marker is never replayed. */
export const makeCommands = <R>(
  storage: CommandStorage<R>,
  connection: CommandConnection<R>,
  client: Pick<SigenClient, "inspectControl" | "validateControl" | "dispatchControl">,
  enabledOperations: readonly ControlOperation[],
  enabledActiveProfileLimits: readonly ActiveProfileLimitScope[] = [],
) => {
  const canDispatch = (change: Command["review"]["change"]) =>
    enabledOperations.includes(change.operation) &&
    (change.operation !== "set_active_energy_profile_limits" ||
      enabledActiveProfileLimits.includes(activeProfileLimitScope(change.setting)));
  const bookFor = (connectionId: string) =>
    storage.read.pipe(
      Effect.flatMap((book) =>
        Effect.fromResult(transitionBook({ type: "connect", book, connectionId })),
      ),
    );

  const save = (book: CommandBook, command: Command) =>
    storage
      .write({
        ...book,
        commands: book.commands.map((item) =>
          item.review.commandId === command.review.commandId ? command : item,
        ),
      })
      .pipe(Effect.as(command));

  const verifyByReadback = (book: CommandBook, command: Command, token: Redacted.Redacted) =>
    Effect.gen(function* verifyCommandReadback() {
      const result = yield* client
        .inspectControl(command.review.stationId, command.review.change, token)
        .pipe(Effect.result);
      const next = yield* Effect.fromResult(
        transitionCommand(
          command,
          result._tag === "Failure"
            ? { reason: result.failure.reason, type: "readFailed" }
            : {
                current: result.success,
                now: yield* Clock.currentTimeMillis,
                type: "observed",
              },
        ),
      );
      return yield* save(book, next);
    });
  return {
    approvalGrants: (stationId: StationId) =>
      connection.run(stationId, (_token, connectionId) =>
        bookFor(connectionId).pipe(
          Effect.map((book) => ({
            grants: book.grants.filter((grant) => grant.scope.stationId === stationId),
          })),
        ),
      ),
    approveCommand: (input: typeof ApproveCommandInput.Type) =>
      connection.run(input.stationId, (_token, connectionId) =>
        Effect.gen(function* approveCommand() {
          const book = yield* bookFor(connectionId);
          const command = yield* find(book, input);
          const now = yield* Clock.currentTimeMillis;
          if (input.mode === "once") {
            const approved = yield* Effect.fromResult(
              transitionCommand(command, {
                type: "approve",
                approval: { kind: "once" },
                input,
                now,
              }),
            );
            return yield* save(book, approved);
          }
          const grant = activeGrant(book, command) ?? {
            createdAt: now,
            grantId: crypto.randomUUID(),
            scope: approvalScope(input.stationId, command.review.change),
          };
          const approved = yield* Effect.fromResult(
            transitionCommand(command, {
              type: "approve",
              approval: { kind: "grant", grantId: grant.grantId },
              input,
              now,
            }),
          );
          const next = yield* Effect.fromResult(transitionBook({ type: "remember", book, grant }));
          return yield* save(next, approved);
        }),
      ),
    executeCommand: (input: typeof CommandInput.Type) =>
      connection.run(input.stationId, (token, connectionId) =>
        Effect.gen(function* executeCommand() {
          const book = yield* bookFor(connectionId);
          const command = yield* find(book, input);
          const decision = yield* Effect.fromResult(
            planExecution(
              command,
              yield* Clock.currentTimeMillis,
              canDispatch(command.review.change),
              activeGrant(book, command)?.grantId,
            ),
          );
          switch (decision.type) {
            case "return": {
              return command;
            }
            case "readback": {
              return yield* verifyByReadback(book, command, token);
            }
            case "reject": {
              return yield* save(book, decision.command);
            }
            case "inspect": {
              break;
            }
            default: {
              return absurd<never>(decision);
            }
          }
          const current = yield* client.inspectControl(
            input.stationId,
            command.review.change,
            token,
          );
          yield* client.validateControl(input.stationId, command.review.change, current, token);
          const marker = yield* Effect.fromResult(
            transitionCommand(command, {
              current,
              now: yield* Clock.currentTimeMillis,
              type: "validated",
            }),
          );
          yield* save(book, marker);
          if (marker.phase.status !== "dispatching") {
            return marker;
          }
          const result = yield* client
            .dispatchControl(input.stationId, command.review.change, token, current)
            .pipe(Effect.result);
          const receipt = yield* Effect.fromResult(
            transitionCommand(
              marker,
              result._tag === "Failure"
                ? { type: "dispatchFailed", reason: result.failure.reason }
                : { type: "accepted" },
            ),
          );
          yield* save(book, receipt);
          return receipt.phase.status === "accepted"
            ? yield* verifyByReadback(book, receipt, token)
            : receipt;
        }),
      ),
    getCommand: (input: typeof CommandInput.Type) =>
      connection.run(input.stationId, (_token, connectionId) =>
        bookFor(connectionId).pipe(Effect.flatMap((book) => find(book, input))),
      ),
    prepareCommand: (input: typeof PrepareCommandInput.Type) =>
      connection.run(input.stationId, (token, connectionId) =>
        Effect.gen(function* prepareCommand() {
          const book = yield* bookFor(connectionId);
          const plan = yield* Effect.fromResult(planPreparation(book, input));
          if (plan.type === "replay") {
            return plan.command;
          }
          const current = yield* client.inspectControl(input.stationId, input.change, token);
          yield* client.validateControl(input.stationId, input.change, current, token);
          const preparedAt = yield* Clock.currentTimeMillis;
          const review = {
            ...input,
            current,
            expiresAt: preparedAt + 300_000,
            preparedAt,
          };
          const result = prepareReviewed(book, {
            ...review,
            reviewFingerprint: yield* fingerprint(review),
          });
          yield* storage.write({
            ...book,
            commands: [...book.commands, result],
          });
          return result;
        }),
      ),
    revokeApproval: (input: typeof RevokeApprovalInput.Type) =>
      connection.run(input.stationId, (_token, connectionId) =>
        Effect.gen(function* revokeApproval() {
          const book = yield* bookFor(connectionId);
          const next = yield* Effect.fromResult(transitionBook({ type: "revoke", book, input }));
          yield* storage.write(next);
          return { grants: next.grants };
        }),
      ),
  };
};

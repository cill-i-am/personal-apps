import { failure } from "@personal/sigen";
import type { SigenFailure } from "@personal/sigen";
import type { ApproveCommandInput, Command, ControlSnapshot } from "@personal/sigen/controls";
import { controlMatches, snapshotConfiguration } from "@personal/sigen/controls";
import { Result, absurd } from "effect";

type Phase = Command["phase"];
type Approval = Extract<Phase, { status: "approved" }>["approval"];
type Review = typeof ApproveCommandInput.Type;
type Reason = SigenFailure["reason"];

type CommandEvent =
  | { type: "approve"; now: number; input: Review; approval: Approval }
  | { type: "validated"; now: number; current: ControlSnapshot }
  | { type: "accepted" }
  | { type: "dispatchFailed"; reason: Reason }
  | { type: "observed"; now: number; current: ControlSnapshot }
  | { type: "readFailed"; reason: Reason };

const withPhase: (command: Command, phase: Phase) => Command = (command, phase) => ({
  review: command.review,
  phase,
});

export const invalidateApproval = (command: Command) =>
  command.phase.status === "prepared" || command.phase.status === "approved"
    ? withPhase(command, {
        reason: "AuthenticationRequired",
        status: "rejected",
      })
    : command;

const stale = (command: Command) => withPhase(command, { reason: "Conflict", status: "rejected" });

type Execution = { type: "return" | "inspect" | "readback" } | { type: "reject"; command: Command };

export const planExecution: (
  command: Command,
  now: number,
  enabled: boolean,
  activeGrantId: string | undefined,
) => Result.Result<Execution, SigenFailure> = (command, now, enabled, activeGrantId) => {
  const { phase, review } = command;
  switch (phase.status) {
    case "verified":
    case "rejected": {
      return Result.succeed({ type: "return" });
    }
    case "dispatching":
    case "accepted":
    case "outcome_unknown": {
      return Result.succeed({ type: "readback" });
    }
    case "prepared": {
      return Result.fail(failure("ApprovalRequired"));
    }
    case "approved": {
      if (!enabled) {
        return Result.fail(failure("UnsupportedCapability"));
      }
      if (review.expiresAt <= now) {
        return Result.succeed({ command: stale(command), type: "reject" });
      }
      if (phase.approval.kind === "grant" && phase.approval.grantId !== activeGrantId) {
        return Result.fail(failure("ApprovalRequired"));
      }
      return Result.succeed({ type: "inspect" });
    }
    default: {
      return absurd<never>(phase);
    }
  }
};

const matchesReview = (command: Command, input: Review, now: number) => {
  const { review, phase } = command;
  return (
    (phase.status === "prepared" || phase.status === "approved") &&
    review.commandId === input.commandId &&
    review.stationId === input.stationId &&
    review.expiresAt > now &&
    review.reviewFingerprint === input.reviewFingerprint &&
    JSON.stringify(review.change) === JSON.stringify(input.change) &&
    JSON.stringify(review.current) === JSON.stringify(input.current)
  );
};

const observation: (
  command: Command,
  event: Extract<CommandEvent, { type: "observed" | "readFailed" }>,
) => Result.Result<Command, SigenFailure> = (command, event) => {
  const { phase, review } = command;
  if (
    phase.status !== "dispatching" &&
    phase.status !== "accepted" &&
    phase.status !== "outcome_unknown"
  ) {
    return Result.fail(failure("Conflict"));
  }
  const { attemptedAt } = phase;
  if (event.type === "observed" && controlMatches(review.change, event.current, review.current)) {
    return Result.succeed(
      withPhase(command, {
        attemptedAt,
        observed: event.current,
        observedAt: event.now,
        status: "verified",
      }),
    );
  }
  return Result.succeed(
    withPhase(command, {
      attemptedAt,
      reason: event.type === "readFailed" ? event.reason : "CommandOutcomeUnknown",
      status: "outcome_unknown",
    }),
  );
};

export const transitionCommand: (
  command: Command,
  event: CommandEvent,
) => Result.Result<Command, SigenFailure> = (command, event) => {
  const { phase, review } = command;
  switch (event.type) {
    case "approve": {
      if (
        !matchesReview(command, event.input, event.now) ||
        (event.input.mode === "once") !== (event.approval.kind === "once")
      ) {
        return Result.fail(failure("Conflict"));
      }
      return Result.succeed(withPhase(command, { approval: event.approval, status: "approved" }));
    }
    case "validated": {
      if (phase.status !== "approved") {
        return Result.fail(failure("ApprovalRequired"));
      }
      if (
        review.expiresAt <= event.now ||
        snapshotConfiguration(event.current) !== snapshotConfiguration(review.current)
      ) {
        return Result.succeed(stale(command));
      }
      return Result.succeed(withPhase(command, { attemptedAt: event.now, status: "dispatching" }));
    }
    case "accepted":
    case "dispatchFailed": {
      if (phase.status !== "dispatching") {
        return Result.fail(failure("Conflict"));
      }
      const { attemptedAt } = phase;
      if (event.type === "accepted") {
        return Result.succeed(withPhase(command, { attemptedAt, status: "accepted" }));
      }
      const { reason } = event;
      return Result.succeed(
        withPhase(
          command,
          reason === "AuthenticationRequired" ||
            reason === "PermissionDenied" ||
            reason === "RateLimited"
            ? { reason, status: "rejected" }
            : { attemptedAt, reason, status: "outcome_unknown" },
        ),
      );
    }
    case "observed":
    case "readFailed": {
      return observation(command, event);
    }
    default: {
      return absurd<never>(event);
    }
  }
};

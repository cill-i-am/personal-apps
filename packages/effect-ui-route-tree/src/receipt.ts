import { Deferred, Duration, Effect, Option, Queue, Stream } from "effect";
import { makeVisitWait } from "./visit.js";
import type { AwaitVisit } from "./visit.js";
import type { RevalidationInput } from "./effect-ui.js";

export const isTargetList = (input: unknown): input is readonly string[] => {
  if (!Array.isArray(input) || !input.length) {
    return false;
  }
  for (const id of input) {
    if (typeof id !== "string") {
      return false;
    }
  }
  return true;
};

/** Terminal route disposition, not a DOM paint, DTO, access decision or mutation result. */
export type RefreshReceipt = "Ready" | "Failed" | "Abandoned" | "Rejected" | "TimedOut";
export interface ReceiptRequest {
  readonly command: RevalidationInput;
  readonly seq: number;
  readonly done: Deferred.Deferred<RefreshReceipt>;
  attempt?: number;
}
export type Refresh = (
  command: RevalidationInput,
  options: { readonly timeout: Duration.Input },
) => Effect.Effect<RefreshReceipt>;

export const makeReceiptController = () => {
  let wait: AwaitVisit | undefined;
  const awaitVisit: AwaitVisit = (seq, opts) =>
    Effect.suspend(() => wait?.(seq, opts) ?? Effect.succeed("Inactive" as const));
  let request: Refresh | undefined;
  const refresh: Refresh = (command, opts) =>
    Effect.suspend(() => request?.(command, opts) ?? Effect.succeed("Rejected" as const));
  const connect = (seq: () => number) =>
    Effect.gen(function* openReceiptPort() {
      const queue = yield* Queue.sliding<ReceiptRequest>(1);
      const visits = makeVisitWait(seq);
      wait = visits.awaitVisit;
      let active: ReceiptRequest | undefined;
      const finish = (r: ReceiptRequest | undefined, result: RefreshReceipt) => {
        if (r === undefined || r !== active) {
          return;
        }
        active = undefined;
        Deferred.doneUnsafe(r.done, Effect.succeed(result));
      };
      const bindAttempt = (r: ReceiptRequest, version: number) => {
        if (r === active) {
          r.attempt = version;
        }
      };
      const send: Refresh = (command, opts) =>
        Effect.suspend(() => {
          let owned: RevalidationInput;
          if (typeof command === "string") {
            owned = command;
          } else if (isTargetList(command)) {
            owned = [...command];
          } else {
            const id = command?._tag === "RouteRetry" ? command.id : undefined;
            if (typeof id !== "string") {
              return Effect.succeed("Rejected" as const);
            }
            owned = { _tag: "RouteRetry", id };
          }
          const parsed =
            opts === undefined || opts === null ? Option.none() : Duration.fromInput(opts.timeout);
          if (Option.isNone(parsed)) {
            return Effect.succeed("Rejected" as const);
          }
          const time = parsed.value;
          if (!Duration.isFinite(time) || Duration.toMillis(time) < 0) {
            return Effect.succeed("Rejected" as const);
          }
          const sequence = seq();
          const prior = active;
          if (prior?.seq === sequence) {
            return Effect.succeed("Rejected" as const);
          }
          if (Duration.isZero(time)) {
            return Effect.succeed("TimedOut" as const);
          }
          const r: ReceiptRequest = { command: owned, seq: sequence, done: Deferred.makeUnsafe() };
          active = r;
          const offered = Queue.offerUnsafe(queue, r);
          if (prior) {
            Deferred.doneUnsafe(prior.done, Effect.succeed("Abandoned"));
          }
          if (!offered) {
            finish(r, "Rejected");
            return Effect.succeed("Rejected" as const);
          }
          return Deferred.await(r.done).pipe(
            Effect.timeoutOption(time),
            Effect.map((o) => Option.getOrElse(o, () => "TimedOut" as const)),
            Effect.ensuring(
              Effect.sync(() => {
                finish(r, "Abandoned");
              }),
            ),
          );
        });
      request = send;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (wait === visits.awaitVisit) {
            wait = undefined;
          }
          if (request === send) {
            request = undefined;
          }
          visits.close();
          finish(active, "Abandoned");
          Queue.shutdownUnsafe(queue);
        }),
      );
      return {
        requests: Stream.fromQueue(queue),
        owns: (r: ReceiptRequest) => active === r,
        finish,
        bindAttempt,
        begin: (s: number, version: number, r: ReceiptRequest | undefined) => {
          visits.begin(s, version);
          if (r && r === active) {
            bindAttempt(r, version);
            return;
          }
          if (active && (active.attempt !== undefined || active.seq !== s)) {
            finish(active, "Abandoned");
          }
        },
        outside: (s: number, version: number) => {
          visits.end(s, version, "Outside");
        },
        terminal: (s: number, version: number, result: "Ready" | "Failed") => {
          const completed = active?.seq === s && active.attempt === version ? active : undefined;
          if (completed) {
            active = undefined;
          }
          visits.end(s, version, result);
          if (completed) {
            Deferred.doneUnsafe(completed.done, Effect.succeed(result));
          }
        },
      };
    });
  return { refresh, awaitVisit, connect };
};
export type ReceiptController = ReturnType<typeof makeReceiptController>;

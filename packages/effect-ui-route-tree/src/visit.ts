import { Deferred, Duration, Effect, Option } from "effect";

/** Passive disposition of one native visit and its selected attempt, never a DOM paint or access proof. */
export type VisitOutcome =
  | "Ready"
  | "Failed"
  | "Outside"
  | "Inactive"
  | "Abandoned"
  | "TimedOut"
  | "Rejected";
export type AwaitVisit = (
  sequence: number,
  options: { readonly timeout: Duration.Input },
) => Effect.Effect<VisitOutcome>;
type End = "Ready" | "Failed" | "Outside";
interface Cell {
  seq: number;
  version: number | undefined;
  users: number;
  done: Deferred.Deferred<VisitOutcome>;
}

export const makeVisitWait = (native: () => number) => {
  let seq = -1;
  let version = -1;
  let outcome: End | undefined;
  let cell: Cell | undefined;
  const stop = (result: VisitOutcome) => {
    if (cell) {
      const c = cell;
      cell = undefined;
      Deferred.doneUnsafe(c.done, Effect.succeed(result));
    }
  };
  const awaitVisit: AwaitVisit = (s, o) =>
    Effect.suspend(() => {
      const time = o === undefined || o === null ? Option.none() : Duration.fromInput(o.timeout);
      if (
        !Number.isSafeInteger(s) ||
        s < 0 ||
        Option.isNone(time) ||
        !Duration.isFinite(time.value) ||
        Duration.toMillis(time.value) < 0
      ) {
        return Effect.succeed("Rejected" as const);
      }
      if (s !== native()) {
        return Effect.succeed("Abandoned" as const);
      }
      if (s === seq && outcome !== undefined) {
        return Effect.succeed(outcome);
      }
      if (Duration.isZero(time.value)) {
        return Effect.succeed("TimedOut" as const);
      }
      if (cell?.seq !== s) {
        stop("Abandoned");
      }
      cell ??= {
        seq: s,
        version: s === seq ? version : undefined,
        users: 0,
        done: Deferred.makeUnsafe(),
      };
      const c = cell;
      c.users += 1;
      return Deferred.await(c.done).pipe(
        Effect.timeoutOption(time.value),
        Effect.map((v) => Option.getOrElse(v, () => "TimedOut" as const)),
        Effect.ensuring(
          Effect.sync(() => {
            c.users -= 1;
            if (c.users === 0 && cell === c) {
              cell = undefined;
            }
          }),
        ),
      );
    });
  return {
    awaitVisit,
    close: () => {
      stop("Abandoned");
    },
    begin: (s: number, v: number) => {
      seq = s;
      version = v;
      outcome = undefined;
      if (cell) {
        if (cell.seq !== s || (cell.version !== undefined && cell.version !== v)) {
          stop("Abandoned");
        } else {
          cell.version = v;
        }
      }
    },
    end: (s: number, v: number, result: End) => {
      if (s !== seq || s !== native() || v !== version) {
        return;
      }
      outcome = result;
      if (cell?.seq === s && cell.version === v) {
        stop(result);
      }
    },
  };
};

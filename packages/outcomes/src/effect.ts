import { Effect, Exit } from "effect";
import { beginRequest, emit } from "@personal-apps/outcomes/http";
import type { App, Capture } from "@personal-apps/outcomes/http";

export const instrumentEffect = <A extends { status: number }, E, R>(
  app: App,
  request: Request | undefined,
  task: Effect.Effect<A, E, R>,
  capture?: Capture,
) => {
  if (!capture) {
    return task;
  }
  return Effect.suspend(() => {
    const finish = beginRequest(app, request?.method ?? "other", capture);
    return task.pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          finish(Exit.isSuccess(exit) ? exit.value.status : 0, request);
        }),
      ),
    );
  });
};

export const observeSessionAlarm =
  (app: "sigen" | "tesco", capture: Capture | undefined) =>
  <A, E, R>(task: Effect.Effect<A, E, R>) => {
    if (!capture) {
      return task;
    }
    return Effect.suspend(() => {
      let start: number;
      let operation: string;
      try {
        start = performance.now();
        operation = crypto.randomUUID();
      } catch {
        return task;
      }
      return task.pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            try {
              return emit(capture, {
                app,
                hop: "session_alarm",
                attempt: 1,
                version: 1,
                operation,
                durationMs: Math.round(performance.now() - start),
                outcome: Exit.isSuccess(exit) ? "returned" : "failed",
              });
            } catch {
              return false;
            }
          }),
        ),
      );
    });
  };

import { Effect, Exit } from "effect";
import { beginRequest } from "@personal-apps/outcomes/http";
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

import { Cause, Effect, Exit, Scope } from "effect";
import { makePaneRestoration } from "effect-ui-route-tree/panes";
import { withPane, viewport, rowAnchorFor } from "./pane-host.mts";

import { frames, listeners, observeTrace } from "./pane-observation.mts";

export const exercise = async (next) => {
  if (typeof next !== "string") {
    throw new TypeError("Expected scenario");
  }
  const { capture, captures, element: invalid, scrolls: retries } = viewport();
  const content = document.createElement("div");
  const host = document.createElement("div");
  host.style.cssText = "width:50px;height:50px;overflow:hidden";
  content.style.cssText = "width:100px;height:100px";
  host.append(content);
  document.body.append(host);
  const element = next === "observe" ? invalid : host;
  const trace = observeTrace(element, content);
  const results = { captures };
  const grow = () => {
    content.style.height = "200px";
    invalid.scrollHeight = 200;
  };
  await withPane(
    Effect.gen(function* exercisePane() {
      const panes = yield* makePaneRestoration({ entryKey: () => "entry" });
      element.scrollTop = 35;
      element.scrollLeft = 3;
      yield* Effect.scoped(
        panes.bind(element, "list", { rowAnchor: { capture, locate: () => 30 } }),
      );
      results.seed = yield* Effect.promise(listeners);
      element.scrollTop = 0;
      element.scrollLeft = 0;
      yield* Effect.promise(frames);
      const bind = rowAnchorFor(capture, (rowAnchor) =>
        panes.bind(element, "list", { restore: true, content, rowAnchor }),
      );
      if (next === "fallback") {
        yield* Effect.scoped(bind((key) => (key === "row" ? undefined : 60)));
      } else if (next === "observe" || next === "locate") {
        const fault = new Error("locate");
        const scope = yield* Scope.fork(yield* Effect.scope);
        const result = yield* Effect.exit(
          Scope.provide(
            bind(() => {
              if (next === "locate") {
                throw fault;
              }
              return 120;
            }),
            scope,
          ),
        );
        if (!Exit.isFailure(result) || !Cause.hasDies(result.cause)) {
          throw new Error("Expected a defect");
        }
        const error = Cause.squash(result.cause);
        results.same =
          error === trace.error &&
          (next === "locate"
            ? error === fault
            : error instanceof TypeError &&
              error.message.includes("ResizeObserver") &&
              error.message.includes("Element"));
        results.immediately = yield* Effect.promise(listeners);
        yield* Scope.close(scope, Exit.void);
        results.afterClose = yield* Effect.promise(listeners);
        grow();
        trace.deliver?.();
        element.scrollTop = 39;
        element.dispatchEvent(new Event("scroll"));
        yield* Effect.scoped(bind((key) => (key === "row" ? 60 : undefined)));
        results.retries = next === "observe" ? retries : [[element.scrollLeft, element.scrollTop]];
      } else {
        let attempts = 0;
        yield* Effect.scoped(
          Effect.gen(function* pending() {
            yield* bind(() => {
              attempts += 1;
              return 120;
            });
            results.bound = yield* Effect.promise(listeners);
            yield* Effect.promise(frames);
            results.delivered = attempts >= 2;
            results.pending = [...trace.scrolls];
            if (next === "close") {
              return;
            }
            if (next !== "grow") {
              element.dispatchEvent(new Event(next));
            }
            grow();
            yield* Effect.promise(frames);
            results.beforeReplay = [...trace.scrolls];
            trace.deliver?.();
          }),
        );
        grow();
        trace.deliver?.();
        yield* Effect.promise(frames);
        results.position = [element.scrollLeft, element.scrollTop];
      }
      results.final = yield* Effect.promise(listeners);
    }),
  );
  return {
    ...results,
    targets: trace.targets.map((target) =>
      new Map([
        [content, "content"],
        [element, "element"],
      ]).get(target),
    ),
    disconnects: trace.disconnects,
    scrolls: trace.scrolls,
    callback: typeof trace.deliver === "function",
  };
};

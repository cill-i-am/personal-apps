import type { PaneRowAnchor } from "effect-ui-route-tree/panes";
import { Route, Router } from "@effect/ui";
import { Effect } from "effect";
import type { Scope } from "effect";

const routes = Route.union({ Home: Route.make("/") });
export const withPane = async <E,>(work: Effect.Effect<void, E, Scope.Scope | Router.Router>) => {
  await Effect.runPromise(
    Effect.scoped(work).pipe(Effect.provide(Router.memory({ routes, url: "/" }))),
  );
};
export const viewport = () => {
  const scrolls: [number, number][] = [];
  const captures: number[] = [];
  const capture = (y: number) => {
    captures.push(y);
    return { key: "row", start: 30 };
  };
  const element = Object.assign(new EventTarget(), {
    scrollLeft: 3,
    scrollTop: 35,
    scrollWidth: 100,
    clientWidth: 50,
    scrollHeight: 100,
    clientHeight: 50,
    scrollTo({ left, top }: { left: number; top: number }) {
      scrolls.push([left, top]);
      this.scrollLeft = left;
      this.scrollTop = top;
    },
  });
  return { element, scrolls, capture, captures };
};

export const rowAnchorFor =
  <A,>(capture: PaneRowAnchor["capture"], bind: (anchor: PaneRowAnchor) => A) =>
  (locate: PaneRowAnchor["locate"]) =>
    bind({ capture, locate });
export const resizeTrace = (onObserve: (target: unknown) => void) => {
  const state: { disconnects: number; deliver?: () => void } = { disconnects: 0 };
  class ResizeProbe {
    readonly trace = state;
    readonly notify = onObserve;
    constructor(deliver: () => void) {
      this.trace.deliver = deliver;
    }
    observe(target: unknown) {
      this.notify(target);
    }
    disconnect() {
      this.trace.disconnects += 1;
    }
  }
  return { state, ResizeProbe };
};

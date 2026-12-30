import { Router } from "@effect/ui";
import { Effect } from "effect";
import type { Scope } from "effect";

/** Host-owned projection for a changing vertical list. Coordinates are content-space
 * pixels from the scroll origin, not viewport coordinates or array indexes.
 * Keep both callbacks synchronous and return undefined for an absent row. */
export interface PaneRowAnchor {
  readonly capture: (
    scrollTop: number,
  ) => { readonly key: string; readonly start: number } | undefined;
  readonly locate: (key: string) => number | undefined;
}
type Position = readonly [
  x: number,
  y: number,
  row?: { readonly key: string; readonly inside: number },
];

/** A capacity-bounded history of *pane positions*, not a history implementation.
 * No window scroll/focus, route data, storage, history.state, navigation or ARIA. */
export interface PaneRestoration {
  readonly bind: (
    element: HTMLElement,
    name: string,
    options?: {
      /** Opt into delayed restoration: the inner content can grow or the viewport can shrink. */
      readonly content?: Element | null;
      /** Also restore this entry on a host-observed history traversal, e.g. fragment-only Back/Forward. */
      readonly restore?: boolean;
      /** Optional stable row identity; physical x/y are always saved as a fallback. */
      readonly rowAnchor?: PaneRowAnchor;
    },
  ) => Effect.Effect<void, never, Router.Router | Scope.Scope>;
}
const nativeKey = (doc: Document | undefined) =>
  (
    doc?.defaultView as
      | { navigation?: { currentEntry?: { key?: string } | null } }
      | null
      | undefined
  )?.navigation?.currentEntry?.key;

const restoredPosition = (cached: Position, y: number, located: boolean) => {
  const [x, , row] = cached;
  if (!row) {
    return cached;
  }
  const next: Position = located ? [x, y, row] : [x, y];
  return next;
};
const capturePosition = (element: HTMLElement, rowAnchor: PaneRowAnchor | undefined) => {
  const x = element.scrollLeft;
  const y = element.scrollTop;
  const row = rowAnchor?.capture(y);
  const captured: Position =
    row &&
    typeof row.key === "string" &&
    row.key.length &&
    typeof row.start === "number" &&
    Number.isFinite(y - row.start)
      ? [x, y, { key: row.key, inside: y - row.start }]
      : [x, y];
  return captured;
};

export const makePaneRestoration = (
  options: {
    readonly capacity?: number;
    /** Stable per browser history entry, including across Back/Forward. NOT an href or navigation sequence. */
    readonly entryKey?: () => string | undefined;
  } = {},
) =>
  Effect.gen(function* openPaneHistory() {
    const capacity = options.capacity ?? 128;
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("Expected a positive integer pane position capacity");
    }
    const positions = new Map<string, Position>();
    let alive = true;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        alive = false;
        positions.clear();
      }),
    );
    const remember = (slot: string, xy: Position) => {
      positions.delete(slot);
      positions.set(slot, xy);
      if (positions.size > capacity) {
        const oldest = positions.keys().next();
        if (oldest.done !== true) {
          positions.delete(oldest.value);
        }
      }
    };
    const bind: PaneRestoration["bind"] = (
      element,
      name,
      { content, restore: hostTraversal, rowAnchor }: Parameters<PaneRestoration["bind"]>[2] = {},
    ) =>
      Effect.gen(function* bindPane() {
        const doc = element.ownerDocument;
        const key = options.entryKey ?? (() => nativeKey(doc));
        const router = yield* Router.Router;
        const location = router.location();
        const entry = key();
        const identified = Boolean(entry) && Boolean(name);
        if (
          !alive ||
          !identified ||
          (doc !== undefined &&
            doc !== null &&
            (element === doc.body ||
              element === doc.documentElement ||
              element === doc.scrollingElement))
        ) {
          return;
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const slot = JSON.stringify([entry, name]);
            const current = () =>
              alive && location.seq === router.location().seq && entry === key();
            const pop = location.action === "pop" || hostTraversal === true;
            const cached = pop ? positions.get(slot) : undefined;
            if (!pop && current() && !positions.has(slot)) {
              remember(slot, capturePosition(element, rowAnchor));
            }
            let observer: ResizeObserver | undefined;
            let waiting = cached !== undefined;
            let edgePosition: readonly [number, number] | undefined;
            const stop = () => {
              waiting = false;
              observer?.disconnect();
              observer = undefined;
            };
            const save = () => {
              if (!current()) {
                stop();
                return;
              }
              if (
                edgePosition &&
                element.scrollLeft === edgePosition[0] &&
                element.scrollTop === edgePosition[1]
              ) {
                return;
              }
              edgePosition = undefined;
              stop();
              remember(slot, capturePosition(element, rowAnchor));
            };
            const restore = () => {
              if (!waiting || !cached) {
                return;
              }
              if (!current()) {
                stop();
                return;
              }
              const [x, original, row] = cached;
              const start = row && rowAnchor ? rowAnchor.locate(row.key) : undefined;
              const projected = typeof start === "number" && row ? start + row.inside : Number.NaN;
              const located = Number.isFinite(projected);
              const limit = element.scrollHeight - element.clientHeight;
              const edge =
                located &&
                typeof start === "number" &&
                limit > 0 &&
                start >= limit &&
                start < element.scrollHeight &&
                projected > limit;
              const target = located ? projected : original;
              const y = edge ? limit : target;
              if (
                Math.abs(x) > element.scrollWidth - element.clientWidth + 1 ||
                Math.abs(y) > limit + 1
              ) {
                return;
              }
              if (edge) {
                edgePosition = [x, y];
              }
              stop();
              remember(slot, restoredPosition(cached, y, located));
              element.scrollTo({ left: x, top: y, behavior: "instant" });
            };
            const intent = ["pointerdown", "touchstart", "wheel", "keydown"] as const;
            const dispose = () => {
              stop();
              element.removeEventListener("scroll", save);
              for (const event of intent) {
                element.removeEventListener(event, stop);
              }
            };
            try {
              element.addEventListener("scroll", save, { passive: true });
              if (waiting) {
                for (const event of intent) {
                  element.addEventListener(event, stop, { passive: true });
                }
                restore();
                if (waiting && content && typeof ResizeObserver !== "undefined") {
                  observer = new ResizeObserver(restore);
                  observer.observe(content);
                  if (element !== content) {
                    observer.observe(element);
                  }
                } else if (waiting) {
                  stop();
                }
              }
              return dispose;
            } catch (error) {
              dispose();
              throw error;
            }
          }),
          (dispose) => Effect.sync(dispose),
        );
      });
    const restoration: PaneRestoration = { bind };
    return restoration;
  });

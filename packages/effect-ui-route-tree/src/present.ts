/** Synchronous value and layout helpers. No Effect runtime initialization. */
export type RouteIssue =
  | { readonly _tag: "NotFound"; readonly message: string }
  | { readonly _tag: "Forbidden"; readonly message: string }
  | { readonly _tag: "Unavailable"; readonly message: string }
  | { readonly _tag: "Redirect"; readonly to: string };
export const notFound = (message: string) =>
  ({
    _tag: "NotFound",
    message,
  }) as const satisfies Extract<RouteIssue, { _tag: "NotFound" }>;
export const forbidden = (message: string) =>
  ({
    _tag: "Forbidden",
    message,
  }) as const satisfies Extract<RouteIssue, { _tag: "Forbidden" }>;
export const unavailable = (message: string) =>
  ({
    _tag: "Unavailable",
    message,
  }) as const satisfies Extract<RouteIssue, { _tag: "Unavailable" }>;
export const redirect = (to: string) =>
  ({
    _tag: "Redirect",
    to,
  }) as const satisfies Extract<RouteIssue, { _tag: "Redirect" }>;

export interface Frame<A = unknown> {
  readonly id: string;
  readonly key: string;
  readonly value: A;
}

/** Checks an origin-relative redirect path. The browser adapter strips the leading # for a hash base before calling this helper. */
export const isLocalRedirect = (path: string) => {
  if (!path.startsWith("/") || path.startsWith("//")) {
    return false;
  }
  for (const char of path) {
    const code = char.codePointAt(0);
    if ((code !== undefined && code <= 32) || code === 127 || char === "\\") {
      return false;
    }
  }
  return true;
};
/** Fold an already-admitted branch around its leaf or boundary. No rendering
 * runtime is required. The application provides stable layout keys. */
export const outlet = <View>(
  frames: readonly Pick<Frame, "id" | "key">[],
  leaf: View,
  layouts: Readonly<Record<string, (frame: Pick<Frame, "id" | "key">, child: View) => View>>,
) => {
  let child = leaf;
  for (let index = frames.length - 1; index >= 0; index -= 1) {
    if (!(index in frames)) {
      continue;
    }
    const frame = frames[index];
    if (frame === undefined) {
      throw new TypeError("Missing frame");
    }
    const render = Object.hasOwn(layouts, frame.id) ? layouts[frame.id] : undefined;
    if (render !== undefined) {
      child = render.call(layouts, frame, child);
    }
  }
  return child;
};

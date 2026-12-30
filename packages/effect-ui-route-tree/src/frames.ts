import * as Option from "effect/Option";
import type { Segment, Snapshot } from "./core.js";
import type { Frame } from "./present.js";

export const output = Symbol.for("effect-ui-route-tree/internal/v2/output");
const frameOwner = Symbol.for("effect-ui-route-tree/internal/v1/frame-owner");
type OwnedFrame = Frame & { readonly [frameOwner]: object };
type FrameSource = Segment<never, unknown, unknown>;
type Loaded<S> = S extends Segment<never, infer A, unknown> ? A : never;
export const ownFrame = (node: { readonly id: string }, key: string, value: unknown) => {
  const envelope = { id: node.id, key, value, [frameOwner]: node };
  Object.defineProperty(envelope, frameOwner, { enumerable: false });
  const frame: OwnedFrame = Object.freeze(envelope);
  return frame;
};
const frameOf = (snapshot: Snapshot<unknown>, segment: FrameSource) =>
  snapshot.frames.find(
    (frame) => Reflect.get(frame, frameOwner) === segment && segment[output](frame, segment),
  );
/** Locate this exact admitted segment in this snapshot, independently of its loaded value. */
export function matchFrame<L, A, R>(
  snapshot: Snapshot<unknown>,
  segment: Segment<L, A, R>,
): Option.Option<Frame<A>>;
export function matchFrame<S extends FrameSource>(
  snapshot: Snapshot<unknown>,
  segment: S,
): Option.Option<Frame<Loaded<S>>>;
export function matchFrame(snapshot: Snapshot<unknown>, segment: FrameSource) {
  return Option.fromNullishOr(frameOf(snapshot, segment));
}
export function data<L, A, R>(
  snapshot: Snapshot<unknown>,
  segment: Segment<L, A, R>,
): A | undefined;
export function data<S extends FrameSource>(
  snapshot: Snapshot<unknown>,
  segment: S,
): Loaded<S> | undefined;
export function data(snapshot: Snapshot<unknown>, segment: FrameSource) {
  return frameOf(snapshot, segment)?.value;
}

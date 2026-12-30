import { Effect } from "effect";

export const eventFor = (anchor: EventTarget) => (type: "focus" | "blur") =>
  Effect.sync(() => anchor.dispatchEvent(new Event(type)));
export const touchFor = (anchor: EventTarget) => (isPrimary: boolean) =>
  Effect.sync(() =>
    anchor.dispatchEvent(
      Object.assign(new Event("pointerdown"), { pointerType: "touch", isPrimary }),
    ),
  );
type Listener = [string, EventListenerOrEventListenerObject | null, boolean];

const capture = (opts?: EventListenerOptions | boolean) =>
  typeof opts === "boolean" ? opts : Boolean(opts?.capture);
export class Link extends EventTarget {
  readonly added: Listener[] = [];
  readonly removed: Listener[] = [];
  override addEventListener(
    name: string,
    fn: EventListenerOrEventListenerObject | null,
    opts?: AddEventListenerOptions | boolean,
  ) {
    this.added.push([name, fn, capture(opts)]);
    super.addEventListener(name, fn, opts);
  }
  override removeEventListener(
    name: string,
    fn: EventListenerOrEventListenerObject | null,
    opts?: EventListenerOptions | boolean,
  ) {
    this.removed.push([name, fn, capture(opts)]);
    super.removeEventListener(name, fn, opts);
  }
}

import assert from "node:assert/strict";
import { Effect, Queue, Stream } from "effect";
import type { Scope } from "effect";
import type {
  ObservedSnapshot,
  SectionSession,
  SectionOutcome,
} from "effect-ui-route-tree/effect-ui";

export const runScoped = async <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  await Effect.runPromise(Effect.scoped(effect).pipe(Effect.timeout("3 seconds")));
export const watchMatched = <L,>(section: SectionSession<L>, includeFailures = false) =>
  Effect.gen(function* subscribe() {
    const settled = yield* Queue.unbounded<ObservedSnapshot<L>>();
    yield* section.changes.pipe(
      Stream.runForEach((e) =>
        e._tag === "Matched" &&
        (e.snapshot.boundary._tag === "Ready" ||
          (includeFailures && e.snapshot.boundary._tag === "Failed"))
          ? Queue.offer(settled, e.snapshot)
          : Effect.void,
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    return settled;
  });
export const countParse = (codec: { readonly parse: (url: string) => unknown }) => {
  const calls: string[] = [];
  const { parse } = codec;
  const observeParse = (url: string) => {
    calls.push(url);
    return parse(url);
  };
  Object.defineProperty(codec, "parse", { value: observeParse });
  return calls;
};
export const outsideLocation = <L,>(event: SectionOutcome<L>) => {
  assert.equal(event._tag, "Outside");
  return event.location;
};

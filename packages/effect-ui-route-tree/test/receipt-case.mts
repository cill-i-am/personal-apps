import { Effect, Queue, Stream } from "effect";
import type { ObservedSnapshot, SectionSession } from "effect-ui-route-tree/effect-ui";

export const observeBoundary = <L,>(section: SectionSession<L>) =>
  Effect.gen(function* firstSettledBoundary() {
    const received = yield* Queue.unbounded<ObservedSnapshot<L>["boundary"]>();
    const watch = yield* section.changes.pipe(
      Stream.runForEach((s) =>
        s._tag === "Matched" && s.snapshot.boundary._tag !== "Pending"
          ? Queue.offer(received, s.snapshot.boundary)
          : Effect.void,
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    const failed = yield* Queue.take(received);
    return { watch, failed };
  });

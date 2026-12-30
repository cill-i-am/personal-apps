import { Context, Deferred, Effect, Stream } from "effect";
import { data, define } from "effect-ui-route-tree";
import { acquireRouteResult, withRouteResult } from "effect-ui-route-tree/server";

const opened: string[] = [];
const closed: string[] = [];
const chunks: string[] = [];
const d = define<string>();
const parent = d.fromDeps(undefined, "parent", {
  deps: (id) => id,
  load: (id) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        opened.push(id);
        return { id, live: true };
      }),
      (handle) =>
        Effect.sync(() => {
          handle.live = false;
          closed.push(handle.id);
        }),
    ),
});
const child = d.child(
  parent,
  "child",
  () => "child",
  (_, handle) => Effect.succeed(handle),
);
const controls = () => ({
  started: Deferred.makeUnsafe<undefined>(),
  permit: Deferred.makeUnsafe<undefined>(),
});
type Controls = ReturnType<typeof controls>;
const makeBody = (id: string, control: Controls, fails = false) =>
  Stream.unwrap(
    Effect.gen(function* acquireBody() {
      const result = yield* acquireRouteResult(id, () => child, { timeout: 500 });
      if (result._tag !== "Ready") {
        return yield* Effect.die(new Error(result._tag));
      }
      const handle = data(result.snapshot, child);
      if (!handle) {
        return yield* Effect.die(new Error("Missing frame"));
      }
      const emit = (n: number) =>
        Effect.sync(() => {
          if (!handle.live) {
            throw new Error("Closed handle");
          }
          const chunk = `${id}:${n}`;
          chunks.push(chunk);
          return chunk;
        });
      return Stream.fromEffect(emit(1)).pipe(
        Stream.concat(
          Stream.fromEffect(
            Effect.gen(function* runMakebody() {
              yield* Deferred.succeed(control.started, undefined);
              yield* Deferred.await(control.permit);
              return fails ? yield* Effect.fail(new Error("producer failed")) : yield* emit(2);
            }),
          ),
        ),
      );
    }),
  );
const body = (id: string, control: Controls, fails = false, signal?: AbortSignal) =>
  Stream.toReadableStreamWith(makeBody(id, control, fails), Context.empty(), {
    strategy: { highWaterMark: 0 },
    signal,
  });
const check = (condition: boolean, message: string) => {
  if (!condition) {
    throw new Error(message);
  }
};
const same = (actual: string[], expected: string[]) => {
  check(
    actual.length === expected.length && expected.every((value, index) => value === actual[index]),
    JSON.stringify({ actual, expected }),
  );
};
const sameRead = (
  actual: ReadableStreamReadResult<string>,
  expected: ReadableStreamReadResult<string>,
) => {
  check(
    actual.done === expected.done && actual.value === expected.value,
    JSON.stringify({ actual, expected }),
  );
};
const bounded = async <A,>(promise: Promise<A>) =>
  await Effect.runPromise(
    Effect.promise(async () => await promise).pipe(
      Effect.timeoutOrElse({
        duration: "1 second",
        orElse: () => Effect.fail(new Error("deadline")),
      }),
    ),
  );
const wait = async (gate: Deferred.Deferred<undefined>) => {
  await Effect.runPromise(Deferred.await(gate).pipe(Effect.timeout("1 second")));
};
const release = async (gate: Deferred.Deferred<undefined>) =>
  await Effect.runPromise(Deferred.succeed(gate, undefined));
const readError = async (read: Promise<unknown>) => {
  try {
    await read;
    return "unexpected";
  } catch (error) {
    return String(error);
  }
};
const a = controls();
const b = controls();
const ra = body("A", a).getReader();
const rb = body("B", b).getReader();
sameRead(await bounded(ra.read()), { done: false, value: "A:1" });
sameRead(await bounded(rb.read()), { done: false, value: "B:1" });
const secondA = ra.read();
const secondB = rb.read();
await Promise.all([wait(a.started), wait(b.started)]);
await bounded(ra.cancel());
sameRead(await bounded(secondA), { done: true, value: undefined });
same(closed, ["A"]);
await release(b.permit);
sameRead(await bounded(secondB), { done: false, value: "B:2" });
sameRead(await bounded(rb.read()), { done: true, value: undefined });
same(closed, ["A", "B"]);

const c = controls();
const rc = body("C", c, true).getReader();
sameRead(await bounded(rc.read()), { done: false, value: "C:1" });
const failure = readError(rc.read());
await wait(c.started);
await release(c.permit);
const failureMessage = await bounded(failure);
check(failureMessage.includes("producer failed"), "Producer failure lost");
same(closed, ["A", "B", "C"]);

const dControl = controls();
const abort = new AbortController();
const rd = body("D", dControl, false, abort.signal).getReader();
sameRead(await bounded(rd.read()), { done: false, value: "D:1" });
abort.abort();
sameRead(await bounded(rd.read()), { done: true, value: undefined });
same(closed, ["A", "B", "C", "D"]);

const escaped = await Effect.runPromise(
  withRouteResult(
    "E",
    () => child,
    { timeout: 500 },
    (result) => {
      if (result._tag !== "Ready") {
        return Effect.die(new Error(result._tag));
      }
      const handle = data(result.snapshot, child);
      if (handle?.live !== true || handle.id !== "E") {
        return Effect.die(new Error("Expected live E handle"));
      }
      return Effect.succeed(
        Stream.fromEffect(
          Effect.sync(() => {
            if (!handle.live) {
              throw new Error("Closed handle");
            }
            return handle.id;
          }),
        ),
      );
    },
  ),
);
const misuse = await bounded(readError(Stream.toReadableStream(escaped).getReader().read()));
check(misuse.includes("Closed handle"), "Escaped stream unexpectedly live");
same(opened, ["A", "B", "C", "D", "E"]);
same(closed, opened);
same(chunks, ["A:1", "B:1", "B:2", "C:1", "D:1"]);
console.log(JSON.stringify({ opened, closed, chunks, failure: await failure, misuse }));

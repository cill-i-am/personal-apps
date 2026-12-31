import { Effect, Stream } from "effect";

export const readJsonBytes = <E>(body: ReadableStream<Uint8Array> | null, invalid: () => E) =>
  Effect.gen(function* readBoundedBody() {
    if (body === null) {
      return yield* Effect.fail(invalid());
    }
    const buffer = new Uint8Array(65_536);
    let length = 0;
    yield* Stream.fromReadableStream({ evaluate: () => body, onError: invalid }).pipe(
      Stream.runForEach((chunk) => {
        if (chunk.byteLength > buffer.byteLength - length) {
          return Effect.fail(invalid());
        }
        buffer.set(chunk, length);
        length += chunk.byteLength;
        return Effect.void;
      }),
    );
    return buffer.subarray(0, length);
  });

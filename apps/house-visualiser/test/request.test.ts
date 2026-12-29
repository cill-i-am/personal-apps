import assert from "node:assert/strict";
import test from "node:test";

import { readBody } from "../server/request";

const post = function post(contentType: string, chunks?: readonly Uint8Array[]) {
  const init = {
    method: "POST",
    headers: { "Content-Type": contentType },
    duplex: "half",
    ...(chunks === undefined
      ? {}
      : {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(chunk);
              }
              controller.close();
            },
          }),
        }),
  };
  return new Request("https://example.invalid", init);
};

await test("POST checks media before body and counts bytes across unannounced chunks", async () => {
  const json = "Application/JSON ; charset=utf-8";
  assert.equal(await readBody(post("text/plain"), 4), 415);
  assert.equal(await readBody(post(json), 4), 400);
  const bytes = new TextEncoder().encode('"é"');
  const chunks = [bytes.slice(0, 2), bytes.slice(2)];
  const request = post(json, chunks);
  assert.equal(request.headers.has("content-length"), false);
  assert.deepEqual(await readBody(request, 4), bytes);
  assert.equal(await readBody(post(json, [...chunks, Uint8Array.of(32)]), 4), 413);
});

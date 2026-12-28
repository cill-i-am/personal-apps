import { expect, test } from "vitest";
import { readJson } from "../src/request.ts";

const request = (body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>) => {
  const init = { method: "POST", body, duplex: "half" } as const;
  return new Request("https://synthetic.invalid/mcp", init);
};
const splitBody = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) {
        controller.enqueue(Uint8Array.of(byte));
      }
      controller.close();
    },
  });
test("reject malformed UTF-8 rather than silently replacing message text", async () => {
  const malformed = Uint8Array.from([
    ...new TextEncoder().encode('{"text":"'),
    0xff,
    ...new TextEncoder().encode('"}'),
  ]);
  await expect(readJson(request(malformed), 1024)).rejects.toThrow();
});

test("reject an incomplete multibyte UTF-8 sequence across stream chunks", async () => {
  const truncated = Uint8Array.from([
    ...new TextEncoder().encode('{"text":"'),
    0xe2,
    0x82,
    ...new TextEncoder().encode('"}'),
  ]);
  await expect(readJson(request(splitBody(truncated)), 1024)).rejects.toThrow();
});

test("accept valid multibyte JSON text across stream chunks", async () => {
  const expected = { text: "a € 🌈" };
  const body = splitBody(new TextEncoder().encode(JSON.stringify(expected)));
  expect(await readJson(request(body), 1024)).toEqual(expected);
});

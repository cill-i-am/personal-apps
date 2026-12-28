import { z } from "zod";
import assert from "node:assert/strict";

const frameSchema = z.object({
  id: z.union([z.number(), z.string(), z.null()]).optional(),
  jsonrpc: z.string().optional(),
  error: z.object({ message: z.string(), code: z.number() }).optional(),
  result: z.unknown().optional(),
});
/**
 * @param {Response} response - JSON or SSE response.
 * @param {number} id - Expected RPC request ID.
 * @param {string} method - Method for error attribution.
 */
export const rpcResult = async (response, id, method) => {
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`${method} HTTP ${response.status} ${body.slice(0, 90)}`);
  }
  const type = response.headers.get("content-type")?.split(";")[0].trim();
  let message;
  if (type === "text/event-stream") {
    for (const record of body.replaceAll(/\r\n?/gu, "\n").split("\n\n")) {
      const data = record
        .split("\n")
        .filter((line) => line === "data" || line.startsWith("data:"))
        .map((line) => line.replace(/^data:? ?/u, ""))
        .join("\n");
      if (!data) {
        continue;
      }
      const frame = frameSchema.parse(JSON.parse(data));
      if (frame.id === id) {
        message = frame;
        break;
      }
    }
  } else {
    assert.equal(type, "application/json");
    message = frameSchema.parse(JSON.parse(body));
  }
  assert.equal(message?.id, id);
  assert.equal(message.jsonrpc, "2.0");
  if (message.error !== undefined) {
    throw Object.assign(new Error(`${method} RPC ${message.error.message.slice(0, 100)}`), {
      code: message.error.code,
    });
  }
  assert.ok(Object.hasOwn(message, "result"));
  return message.result;
};

/**
 * @param {string} url - Returned OAuth callback URL.
 * @param {string} redirect - Exact registered redirect.
 * @param {string} state - Expected single-use authorization state.
 */
export const authorizationCode = (url, redirect, state) => {
  const callback = new URL(url);
  assert.equal(callback.origin + callback.pathname, redirect);
  assert.deepEqual(callback.searchParams.getAll("state"), [state]);
  const codes = callback.searchParams.getAll("code");
  assert.equal(codes.length, 1);
  assert.ok(codes[0] ?? "");
  return codes[0];
};

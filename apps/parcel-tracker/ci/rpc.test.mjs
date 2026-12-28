import assert from "node:assert/strict";
import test from "node:test";
import { authorizationCode, rpcResult } from "./rpc.mjs";

const message = { id: 1, jsonrpc: "2.0", result: { ok: true } };
await test("MCP smoke reads matching responses from JSON and multiline SSE", async () => {
  assert.deepEqual(await rpcResult(Response.json(message), 1, "test"), message.result);
  const frames = new Response(
    ': ping\r\n\r\ndata: {"id":2}\r\n\r\ndata: {"id":1,\r\ndata:"jsonrpc":"2.0","result":{"ok":true}}\r\n\r\n',
    { headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
  assert.deepEqual(await rpcResult(frames, 1, "test"), message.result);
});
await test("MCP smoke rejects mismatched requests and preserves server errors", async () => {
  await assert.rejects(rpcResult(Response.json(message), 2, "test"), { code: "ERR_ASSERTION" });
  const error = { code: -32_602, message: "Unknown tool" };
  await assert.rejects(rpcResult(Response.json({ id: 1, jsonrpc: "2.0", error }), 1, "test"), {
    code: error.code,
    message: "test RPC Unknown tool",
  });
});

await test("reject missing, duplicate and mismatched state before exchanging the code", () => {
  const target = "https://client.example.invalid/cb";
  const read = (query) => authorizationCode(`${target}?code=demo${query}`, target, "ok");
  assert.equal(read("&state=ok"), "demo");
  for (const query of ["", "&state=wrong", "&state=ok&state=wrong"]) {
    assert.throws(() => read(query), { code: "ERR_ASSERTION" });
  }
});
await test("RPC rejects absent results and accepts explicit null", async () => {
  const envelope = { id: 9, jsonrpc: "2.0" };
  await assert.rejects(rpcResult(Response.json(envelope), 9, "test"), { code: "ERR_ASSERTION" });
  assert.equal(await rpcResult(Response.json({ ...envelope, result: null }), 9, "test"), null);
});

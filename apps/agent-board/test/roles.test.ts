import { operation } from "@personal-apps/outcomes";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, expect, it } from "vitest";
import { Schema } from "effect";
import { actorRegistry } from "../src/actors.ts";

const actors = ["opaque-17", "opaque-39", "opaque.52"];
const RpcResponse = Schema.Struct({
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Unknown),
});
const ToolResult = Schema.Struct({ structuredContent: Schema.Struct({ result: Schema.Unknown }) });
const MessageId = Schema.Struct({ id: Schema.String });
const PollResult = Schema.Struct({
  cursor: Schema.String,
  events: Schema.Array(Schema.Struct({ data: Schema.Struct({ message_id: Schema.String }) })),
});
const Catalog = Schema.Struct({
  tools: Schema.Array(Schema.Struct({ name: Schema.String, inputSchema: Schema.Unknown })),
});
const decode = Schema.decodeUnknownSync;
let mf: Miniflare | undefined;

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      name: "board-role-probe",
      modules: true,
      scriptPath: "dist/worker.mjs",
      compatibilityDate: "2026-12-17",
      durableObjects: { BOARD: { className: "Board", useSQLite: true } },
      r2Buckets: ["FILES"],
      bindings: { BOARD_ACTORS: JSON.stringify(actors) },
      telemetry: { enabled: false },
      host: "127.0.0.1",
    }),
  );
  await mf.ready;
});
afterAll(async () => {
  await mf?.dispose();
});

const rpc = async (actor: string, method: string, params: unknown = {}, workspace = "one") => {
  if (mf === undefined) {
    throw new Error("Missing local runtime");
  }
  const response = await mf.dispatchFetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer local-${workspace}-${actor}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = decode(RpcResponse)(await response.json());
  return { status: response.status, ...body };
};
const tool = async (actor: string, name: string, args: unknown = {}) => {
  const response = await rpc(actor, "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  return decode(ToolResult)(response.result).structuredContent.result;
};
it("registry rejects duplicate, malformed and fixture-only roles", () => {
  expect(actorRegistry(JSON.stringify(actors))).toEqual(actors);
  expect(() => actorRegistry(JSON.stringify(["x", "x", "y"]))).toThrow();
  expect(() => actorRegistry(JSON.stringify(["x", "intruder", "y"]))).toThrow();
  expect(() => actorRegistry(undefined)).toThrow();
});
it("actual local Worker uses remapped opaque registry for catalog, isolation and event routing", async () => {
  const discovery = await rpc("opaque-17", "tools/list");
  const catalog = decode(Catalog)(discovery.result);
  expect(JSON.stringify(catalog)).toContain("opaque-39");
  expect(JSON.stringify(catalog)).not.toContain("actorA");
  const firstPoll = await rpc("opaque-39", "events/poll", {
    name: "message.created",
    arguments: {},
    cursor: null,
  });
  const initial = decode(PollResult)(firstPoll.result);
  const sent = decode(MessageId)(
    await tool("opaque-17", "send_message", {
      key: "opaque-message",
      text: "synthetic",
      kind: "note",
      recipients: ["opaque-39"],
    }),
  );
  expect(await tool("opaque-39", "list_inbox")).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: sent.id })]),
  );
  expect(await tool("opaque.52", "list_inbox")).toEqual([]);
  const nextPoll = await rpc("opaque-39", "events/poll", {
    name: "message.created",
    arguments: {},
    cursor: initial.cursor,
  });
  const replay = decode(PollResult)(nextPoll.result);
  expect(replay.events.map((event) => event.data.message_id)).toEqual([sent.id]);
  const foreign = await rpc("opaque.52", "events/poll", {
    name: "message.created",
    arguments: {},
    cursor: initial.cursor,
  });
  expect(foreign.error).toBeDefined();
  const unknown = await rpc("actorA", "tools/list");
  expect(unknown.status).toBe(401);
  const forbidden = await rpc("opaque-17", "tools/call", {
    name: "send_message",
    arguments: { key: "invalid", text: "synthetic", kind: "note", recipients: ["actorA"] },
  });
  expect(forbidden.status).toBe(400);
  const crossWorkspace = await rpc(
    "opaque-39",
    "tools/call",
    { name: "read_message", arguments: { id: sent.id } },
    "two",
  );
  expect(crossWorkspace.status).toBe(404);
});
it("emits a redacted MCP denial without exposing the actor to either sink", async () => {
  const logs: string[] = [];

  const observe = operation({
    app: "board",
    diagnostic: (entry) => {
      logs.push(JSON.stringify(entry));
      throw new Error("sink unavailable");
    },
  });
  const check = async (actor: string, method: string) =>
    await observe(
      "mcp",
      async () => await rpc(actor, method),
      (r) => {
        if (r.status === 401 || r.status === 403) {
          return "denied";
        }
        return r.status >= 200 && r.status < 300 && r.error === undefined ? "served" : "failed";
      },
    );
  const response = await check("PRIVATE-MARKER", "tools/list");
  expect(response.status).toBe(401);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain('"outcome":"denied"');
  expect(logs[0]).not.toContain("PRIVATE-MARKER");
  const bad = await check("opaque-17", "bad-method");
  expect(bad.error).toBeDefined();
  expect(logs[1]).toContain('"outcome":"failed"');
});

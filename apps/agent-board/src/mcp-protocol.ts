import { capture } from "@personal-apps/outcomes/capture";
import { rpcFailure } from "@personal-apps/outcomes/http";
import type { Rpc } from "./board.ts";
import { EVENTS_EXTENSION } from "./events.ts";

export const modernVersion = "2026-07-28";
const legacyVersions = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);
const supported = [modernVersion, ...legacyVersions];
const metaKey = "io.modelcontextprotocol/protocolVersion";
type RpcRequest = typeof Rpc.Type;
type RpcId = string | number | null;
const objectRecord: (value: unknown) => Record<string, unknown> | undefined = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
const decodedName = (value: string | null) => {
  if (value === null || !value.startsWith("=?base64?") || !value.endsWith("?=")) {
    return value;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(atob(value.slice(9, -2)), (character) => character.codePointAt(0) ?? 0),
    );
  } catch {
    return null;
  }
};
const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const serverInfo = { name: "agent-board-preview", version: "0.2.0" };
export const privateCache = { ttlMs: 0, cacheScope: "private" };
export const rpcError = (
  id: RpcId,
  code: number,
  message: string,
  status = 200,
  data?: Record<string, unknown>,
) =>
  rpcFailure(
    Response.json(
      { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } },
      { status, headers },
    ),
    capture,
  );
export const rpcResult = (id: RpcId, result: unknown, modern = false) => {
  const payload = modern
    ? {
        ...objectRecord(result),
        resultType: "complete",
        _meta: { "io.modelcontextprotocol/serverInfo": serverInfo },
      }
    : result;
  return Response.json({ jsonrpc: "2.0", id, result: payload }, { headers });
};
type Protocol =
  | { kind: "modern" | "legacy"; params: unknown }
  | { kind: "error"; response: Response };
const namedMethods = new Set([
  "tools/call",
  "events/poll",
  "events/subscribe",
  "events/unsubscribe",
  "events/stream",
]);
const validNameHeader = (request: Request, method: string, name: unknown) =>
  !namedMethods.has(method) ||
  (typeof name === "string" && decodedName(request.headers.get("mcp-name")) === name);
export const protocolFor: (request: Request, rpc: RpcRequest) => Protocol = (request, rpc) => {
  const params = objectRecord(rpc.params);
  const meta = objectRecord(params?._meta);
  const version = meta?.[metaKey];
  const header = request.headers.get("mcp-protocol-version");
  const modern =
    version !== undefined || header === modernVersion || rpc.method === "server/discover";
  if (!modern) {
    if (header !== null && !legacyVersions.has(header)) {
      return {
        kind: "error",
        response: rpcError(rpc.id, -32_022, "Unsupported protocol version", 400, {
          supported,
          requested: header,
        }),
      };
    }
    return { kind: "legacy", params: rpc.params };
  }
  if (
    typeof version !== "string" ||
    header !== version ||
    request.headers.get("mcp-method") !== rpc.method
  ) {
    return {
      kind: "error",
      response: rpcError(rpc.id, -32_020, "Missing or mismatched routing headers", 400),
    };
  }
  if (version !== modernVersion) {
    return {
      kind: "error",
      response: rpcError(rpc.id, -32_022, "Unsupported protocol version", 400, {
        supported,
        requested: version,
      }),
    };
  }
  if (objectRecord(meta?.["io.modelcontextprotocol/clientCapabilities"]) === undefined) {
    return {
      kind: "error",
      response: rpcError(rpc.id, -32_602, "Missing or invalid client capabilities", 400),
    };
  }
  if (!validNameHeader(request, rpc.method, params?.name)) {
    return {
      kind: "error",
      response: rpcError(rpc.id, -32_020, "Missing or mismatched Mcp-Name header", 400),
    };
  }
  const clean = Object.fromEntries(Object.entries(params ?? {}).filter(([key]) => key !== "_meta"));
  return { kind: "modern", params: clean };
};
export const canPoll = (scopes: readonly string[]) =>
  scopes.includes("board:events") && scopes.includes("board:read");
export const discovery = (scopes: readonly string[]) => ({
  ...privateCache,
  supportedVersions: supported,
  capabilities: {
    tools: {},
    ...(canPoll(scopes) ? { extensions: { [EVENTS_EXTENSION]: {} } } : {}),
  },
  serverInfo,
});
export const legacyInitialize = (params: unknown, scopes: readonly string[]) => {
  const version = objectRecord(params)?.protocolVersion;
  const protocolVersion =
    typeof version === "string" && legacyVersions.has(version) ? version : "2025-11-25";
  return {
    protocolVersion,
    capabilities: {
      tools: {},
      ...(scopes.includes("board:events") ? { events: {}, experimental: { events: {} } } : {}),
    },
    serverInfo: { name: "agent-board-preview", version: "0.2.0" },
  };
};
export const eventMethodError = (
  rpc: RpcRequest,
  kind: "modern" | "legacy",
  scopes: readonly string[],
) => {
  if (!rpc.method.startsWith("events/")) {
    return null;
  }
  if (kind === "legacy" && rpc.method === "events/poll") {
    return rpcError(rpc.id, -32_601, "Method not found", 404);
  }
  if (kind === "modern" && !canPoll(scopes)) {
    return Response.json(
      {
        jsonrpc: "2.0",
        id: rpc.id,
        error: { code: -32_024, message: "Forbidden: event requires read and events grants" },
      },
      {
        status: 403,
        headers: {
          ...headers,
          "www-authenticate": 'Bearer error="insufficient_scope", scope="board:read board:events"',
        },
      },
    );
  }
  if (
    kind === "modern" &&
    (rpc.method === "events/subscribe" ||
      rpc.method === "events/unsubscribe" ||
      rpc.method === "events/stream")
  ) {
    return rpcError(rpc.id, -32_026, "Unsupported delivery mode", 200, {
      feature: "deliveryMode",
      value: rpc.method === "events/stream" ? "push" : "webhook",
    });
  }
  if (kind === "modern" && rpc.method === "events/list") {
    const cursor = objectRecord(rpc.params)?.cursor;
    if (cursor !== undefined && cursor !== null) {
      return rpcError(rpc.id, -32_602, "Invalid catalog cursor");
    }
  }
  if (kind === "modern" && rpc.method !== "events/list" && rpc.method !== "events/poll") {
    return rpcError(rpc.id, -32_601, "Method not found", 404);
  }
  return null;
};

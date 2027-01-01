import { capturePreview } from "@personal-apps/outcomes/eu";
import { instrument } from "@personal-apps/outcomes/http";
import type { ExportedHandler } from "@cloudflare/workers-types";
import { decode, Rpc, toolCatalog } from "./board.ts";
import { actorRegistry } from "./actors.ts";
import type { BoardEnv } from "./board.ts";
import { handleAuthRequest, withBoardAuth } from "./auth.ts";
import type { AuthEnv } from "./auth.ts";
import { FaultError, reject } from "./fault.ts";
import { readJson } from "./request.ts";
import {
  discovery,
  eventMethodError,
  legacyInitialize,
  privateCache,
  protocolFor,
  rpcError,
  rpcResult,
} from "./mcp-protocol.ts";

export { Board } from "./board.ts";
type Env = BoardEnv & AuthEnv & { REVISION?: string };
const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const requiredScope = (method: string, params: unknown) => {
  if (
    method === "initialize" ||
    method === "server/discover" ||
    method === "ping" ||
    method === "tools/list"
  ) {
    return null;
  }
  if (method.startsWith("events/")) {
    return "board:events";
  }
  if (method !== "tools/call") {
    return "board:read";
  }
  const name =
    typeof params === "object" && params !== null && "name" in params ? params.name : null;
  if (name === "send_message" || name === "upload_attachment") {
    return "board:send";
  }
  if (name === "claim_task" || name === "complete_task") {
    return "board:tasks";
  }
  return "board:read";
};
const staticRpc = (
  rpc: typeof Rpc.Type,
  scopes: readonly string[],
  kind: "modern" | "legacy",
  actors: readonly string[],
) => {
  const { id } = rpc;
  const modern = kind === "modern";
  if (rpc.method === "server/discover" && modern) {
    return rpcResult(id, discovery(scopes), true);
  }
  if (rpc.method === "initialize") {
    return modern
      ? rpcError(id, -32_601, "Method not found", 404)
      : rpcResult(id, legacyInitialize(rpc.params, scopes));
  }
  if (rpc.method === "ping") {
    return modern ? rpcError(id, -32_601, "Method not found", 404) : rpcResult(id, {});
  }
  if (rpc.method === "tools/list") {
    const tools = toolCatalog(actors).filter((tool) => {
      const scope = requiredScope("tools/call", { name: tool.name });
      return scope !== null && scopes.includes(scope);
    });
    return rpcResult(id, { tools, ...(modern ? privateCache : {}) }, modern);
  }
  return null;
};
const dispatchRpc = async (
  request: Request,
  env: Env,
  identity: Parameters<Parameters<typeof withBoardAuth>[2]>[0],
  rpc: typeof Rpc.Type,
) => {
  const protocol = protocolFor(request, rpc);
  if (protocol.kind === "error") {
    return protocol.response;
  }
  const { id, method } = rpc;
  const modern = protocol.kind === "modern";
  const eventError = eventMethodError(
    { ...rpc, params: protocol.params },
    protocol.kind,
    identity.scopes,
  );
  if (eventError !== null) {
    return eventError;
  }
  const local = staticRpc(rpc, identity.scopes, protocol.kind, actorRegistry(env.BOARD_ACTORS));
  if (local !== null) {
    return local;
  }
  const scope = requiredScope(method, protocol.params);
  if (scope !== null && !identity.scopes.includes(scope)) {
    return Response.json(
      { jsonrpc: "2.0", id, error: { code: 403, message: "insufficient scope" } },
      {
        status: 403,
        headers: {
          ...headers,
          "www-authenticate": `Bearer error="insufficient_scope", scope="${scope}"`,
        },
      },
    );
  }
  const result = await env.BOARD.getByName(identity.workspace).dispatch(
    { ...identity, protocol: protocol.kind },
    method,
    protocol.params,
  );
  if (!result.ok) {
    if ("code" in result) {
      return rpcError(id, result.code ?? -32_000, result.message, result.status, result.data);
    }
    if (modern && result.status === 404 && result.message === "method not found") {
      return rpcError(id, -32_601, result.message, 404);
    }
    return rpcError(id, modern ? -32_000 : result.status, result.message, result.status);
  }
  return rpcResult(id, result.value, modern);
};
const worker = {
  fetch: async (request: Request, env: Env) => {
    const url = new URL(request.url);
    const auth = await handleAuthRequest(request, env);
    if (auth) {
      return auth;
    }
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json(
        { status: "ok", revision: env.REVISION ?? "local", mode: "private-preview" },
        { headers },
      );
    }
    if (url.pathname !== "/mcp") {
      return new Response("Not found", { status: 404, headers });
    }
    if (request.method !== "POST") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { ...headers, allow: "POST" },
      });
    }
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== env.AUTH_ORIGIN) {
      return new Response("Origin not allowed", { status: 403, headers });
    }
    return await withBoardAuth(request, env, async (identity) => {
      let id: string | number | null = null;
      try {
        if (request.headers.get("content-type")?.startsWith("application/json") !== true) {
          reject(415, "JSON required");
        }
        const raw = await readJson(request, 96_000);
        if (
          typeof raw === "object" &&
          raw !== null &&
          "method" in raw &&
          (raw.method === "notifications/initialized" ||
            raw.method === "notifications/cancelled") &&
          !("id" in raw)
        ) {
          return new Response(null, { status: 202, headers });
        }
        const rpc = decode(Rpc, raw);
        ({ id } = rpc);
        return await dispatchRpc(request, env, identity, rpc);
      } catch (error) {
        const status = error instanceof FaultError ? error.status : 400;
        return Response.json(
          {
            jsonrpc: "2.0",
            id,
            error: {
              code: status,
              message: error instanceof FaultError ? error.message : "invalid request",
            },
          },
          { status, headers },
        );
      }
    });
  },
} satisfies ExportedHandler<Env>;

export default {
  fetch: async (request: Request, env: Env, ctx?: { waitUntil: (p: Promise<unknown>) => void }) => {
    if (env.OUTCOME_MODE !== "operational") {
      return await worker.fetch(request, env);
    }
    const probe =
      request.method === "POST" &&
      new URL(request.url).pathname === "/mcp" &&
      !request.headers.has("authorization");
    const capture = capturePreview(
      "board",
      env.POSTHOG_PROJECT_KEY,
      ctx,
      undefined,
      probe ? "probe" : false,
    );
    return await instrument("board", worker.fetch, capture)(request, env);
  },
};

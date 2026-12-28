import type {
  Response as WorkerResponse,
  ResponseInit as WorkerResponseInit,
  WebSocket as WorkerSocket,
} from "@cloudflare/workers-types";
import { handleApiProbe } from "@personal-apps/api-probe";
import { handleMcpProbe } from "@personal-apps/mcp-probe";
import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

declare const Response: new (body: string | null, init?: WorkerResponseInit) => WorkerResponse;
declare const WebSocketPair: new () => { 0: WorkerSocket; 1: WorkerSocket };

const nativeUpgrade = () => {
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      server.send(`reply:${event.data}`);
    }
  });
  return new Response(null, { status: 101, webSocket: client });
};

export default {
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (path !== "/api" && path !== "/mcp") {
      return new Response("not found", { status: 404 });
    }
    const upgrade = request.headers.get("upgrade") === "websocket";
    const original = upgrade
      ? nativeUpgrade()
      : new Response("data: synthetic\n\n", {
          headers: { "content-type": "text/event-stream", "x-probe": path },
        });
    const response = await Effect.runPromise(
      path === "/api"
        ? handleApiProbe(async () => {
            const delegated = await Promise.resolve(original);
            return delegated;
          })
        : handleMcpProbe(original),
    );
    if (upgrade && (response.body._tag !== "Raw" || response.body.body !== original)) {
      return new Response("upgrade identity lost", { status: 500 });
    }
    return HttpServerResponse.toWeb(response);
  },
};

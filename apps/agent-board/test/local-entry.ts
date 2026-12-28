import type { ExportedHandler } from "@cloudflare/workers-types";
import { Rpc, decode } from "../src/board.ts";
import type { BoardEnv, Identity } from "../src/board.ts";
import { actorRegistry } from "../src/actors.ts";
import { FaultError, reject } from "../src/fault.ts";

export { Board } from "../src/board.ts";
const authenticate: (request: Request, env: BoardEnv) => Identity = (request, env) => {
  const match = /^Bearer local-(?<workspace>one|two)-(?<actor>[a-zA-Z0-9._-]{1,64})$/u.exec(
    request.headers.get("authorization") ?? "",
  );
  if (!match?.groups) {
    return reject(401, "synthetic identity required");
  }
  const { actor } = match.groups;
  if (
    actor === undefined ||
    (!actorRegistry(env.BOARD_ACTORS).includes(actor) && actor !== "intruder")
  ) {
    return reject(401, "synthetic identity required");
  }
  return { actor, workspace: match.groups.workspace ?? "" };
};
export default {
  async fetch(request: Request, env: BoardEnv) {
    let id: string | number | null = null;
    try {
      if (new URL(request.url).pathname !== "/mcp" || request.method !== "POST") {
        return reject(404, "not found");
      }
      const who = authenticate(request, env);
      const rpc = decode(Rpc, await request.json());
      ({ id } = rpc);
      const result = await env.BOARD.getByName(who.workspace).dispatch(who, rpc.method, rpc.params);
      if (!result.ok) {
        return Response.json(
          { jsonrpc: "2.0", id, error: { code: result.status, message: result.message } },
          { status: result.status },
        );
      }
      return Response.json({ jsonrpc: "2.0", id, result: result.value });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "unknown error";
      return Response.json(
        {
          jsonrpc: "2.0",
          id,
          error: { code: error instanceof FaultError ? error.status : -32_000, message: detail },
        },
        { status: error instanceof FaultError ? error.status : 400 },
      );
    }
  },
} satisfies ExportedHandler<BoardEnv>;

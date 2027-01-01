import { capture } from "@personal-apps/outcomes/capture";
import { instrument } from "@personal-apps/outcomes/http";
import type { Fetcher, R2Bucket } from "@cloudflare/workers-types";
import { drizzle } from "drizzle-orm/d1";

import type { AuthBindings } from "./auth";
import { createAuth } from "./auth";
import { serveMcp } from "./mcp";
import { authenticateMcp, endpoint, grantPath, issueGrant } from "./mcp-access";
import { readiness } from "./readiness";
import { readBody } from "./request";
import { StorageProblem, revisionStorage } from "./storage";
import type { RevisionStorage } from "./tenancy";
import { handleWorkspace } from "./tenancy";

export interface WorkerBindings extends AuthBindings {
  readonly ASSETS: Fetcher;
  readonly HOUSE_REVISION: string;
  readonly FILES: R2Bucket;
}
const fail = function fail(status: number, error: string) {
  return Response.json({ error }, { status });
};

const health = async function health(env: WorkerBindings) {
  const { HOUSE_STAGE: stage, HOUSE_REVISION: sha } = env;
  if (
    (stage !== "local" && stage !== "staging" && stage !== "production") ||
    typeof sha !== "string" ||
    (!/^[0-9a-f]{40}$/u.test(sha) && (stage === "production" || sha !== stage))
  ) {
    return fail(503, "Unavailable");
  }

  const status: Promise<unknown> = Promise.resolve(drizzle(env.DB).run(readiness));
  const [db, reserved] = await Promise.all([status, env.FILES.head("_health/reserved")]);
  if (
    typeof db !== "object" ||
    db === null ||
    !("success" in db) ||
    db.success !== true ||
    reserved !== null
  ) {
    return fail(503, "Unavailable");
  }
  return Response.json({ stage, revision: sha, ok: true });
};

const boundedRequest = async function boundedRequest(request: Request, limit = 524_288) {
  if (request.method !== "POST") {
    return request;
  }
  const bytes = await readBody(request, limit);
  if (typeof bytes === "number") {
    return fail(bytes, bytes === 413 ? "RequestTooLarge" : "ExpectedJSON");
  }
  return new Request(request.url, {
    method: "POST",
    headers: request.headers,
    body: bytes,
  });
};

const remote = async function remote(
  request: Request,
  env: AuthBindings,
  storage: RevisionStorage,
) {
  const grant = await authenticateMcp(request, env);
  if (!grant) {
    const response = fail(401, "SignInRequired");
    response.headers.set(
      "WWW-Authenticate",
      'Bearer realm="house-visualiser", scope="design:read"',
    );
    return response;
  }
  if (request.method !== "POST") {
    const response = fail(405, "MethodNotAllowed");
    response.headers.set("Allow", "POST");
    return response;
  }
  const body = await boundedRequest(request, 16_384);
  return body instanceof Response
    ? body
    : await serveMcp(body, {
        env: { DB: env.DB, APP_ORIGIN: env.APP_ORIGIN },
        grant,
        storage: { get: storage.get },
      });
};

const matchesActor = function matchesActor(request: Request, id: string) {
  const expected = request.headers.get("X-House-Actor");
  return (request.method === "GET" && expected === null) || expected === id;
};

const route: (request: Request, env: WorkerBindings) => Promise<Response> = async function route(
  request,
  env,
) {
  const url = new URL(request.url);
  const from = request.headers.get("Origin");
  const originRequired = request.method !== "GET" && url.pathname !== endpoint;
  if (url.origin !== env.APP_ORIGIN || (from === null ? originRequired : from !== env.APP_ORIGIN)) {
    return fail(403, "Forbidden");
  }
  if (!url.pathname.startsWith("/api/")) {
    return fail(404, "NotFound");
  }
  if (url.pathname === "/api/health") {
    if (request.method !== "GET") {
      return fail(405, "MethodNotAllowed");
    }
    if (request.url.includes("?")) {
      return fail(400, "InvalidRequest");
    }
    return await health(env);
  }
  const auth = createAuth(env);
  const storage = revisionStorage(env.FILES);
  if (url.pathname === endpoint) {
    return request.url.includes("?")
      ? fail(400, "InvalidRequest")
      : await remote(request, env, storage);
  }
  if (url.pathname.startsWith("/api/auth/")) {
    return await auth.handle(request);
  }
  const identity = await auth.getIdentity(request);
  if (!identity) {
    return fail(401, "SignInRequired");
  }
  if (url.pathname === grantPath) {
    if (
      request.method !== "POST" ||
      request.url.includes("?") ||
      request.headers.has("authorization")
    ) {
      return fail(400, "InvalidRequest");
    }
    const input = await boundedRequest(request, 1024);
    return input instanceof Response ? input : await issueGrant(input, env, identity);
  }
  if (!matchesActor(request, identity.id)) {
    return fail(412, "SessionChanged");
  }
  const body = await boundedRequest(request);
  if (body instanceof Response) {
    return body;
  }
  return await handleWorkspace(body, env.DB, identity, storage);
};

const worker = {
  fetch: async (request: Request, env: WorkerBindings) => {
    const response = await route(request, env).catch((error: unknown) => {
      if (error instanceof StorageProblem) {
        return error.code === "InvalidDocument" ? fail(400, error.code) : fail(404, "NotFound");
      }
      return fail(503, "Unavailable");
    });
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("X-Content-Type-Options", "nosniff");
    return response;
  },
} satisfies { fetch: (request: Request, env: WorkerBindings) => Promise<Response> };

export default { fetch: instrument("house", worker.fetch, capture) };

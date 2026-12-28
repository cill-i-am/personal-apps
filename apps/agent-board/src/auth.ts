import type { D1Database } from "@cloudflare/workers-types";
import { mcp, requireMcpAuth } from "@better-auth/mcp";
import { passkey } from "@better-auth/passkey";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { APIError, getAuthoritativeSessionFromCtx } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import { Schema } from "effect";
import { FaultError } from "./fault.ts";
import { readJson } from "./request.ts";
import { actorRegistry } from "./actors.ts";

export interface AuthEnv {
  AUTH_DB: D1Database;
  AUTH_ORIGIN: string;
  BETTER_AUTH_SECRET: string;
  OWNER_ENROLLMENT_SECRET?: string;
  BOARD_ACTORS: string;
}
const boardScopes = ["board:read", "board:send", "board:tasks", "board:events"] as const;
export const authScopes = [...boardScopes, "offline_access"] as const;
type Actor = string;
export interface AuthIdentity {
  clientId: string;
  actor: Actor;
  workspace: string;
  scopes: readonly string[];
}

const ScopeSchema = Schema.Literals(authScopes);
const ClientInput = Schema.Struct({
  actor: Schema.String,
  redirectUri: Schema.String,
  scopes: Schema.Array(ScopeSchema),
});
const BootstrapInput = Schema.Struct({ secret: Schema.String });
const RevokeInput = Schema.Struct({ clientId: Schema.String });
const ownerId = "board-owner";
const enrollmentCookie = "board-enrollment";
const workspace = "preview";
const enrollmentDurationSeconds = 600;
const ownerFreshAgeSeconds = 300;
const ownerJsonLimit = 8192;
const utf8 = new TextEncoder();
const hash = async (value: string) => {
  const bytes = await crypto.subtle.digest("SHA-256", utf8.encode(value));
  return Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, "0")).join("");
};
const equalDigest = (left: string, right: string) =>
  crypto.subtle.timingSafeEqual(utf8.encode(left), utf8.encode(right));
const configuredOrigin = (env: AuthEnv) => {
  const base = new URL(env.AUTH_ORIGIN);
  if (
    base.origin !== env.AUTH_ORIGIN ||
    (base.protocol !== "https:" &&
      !(base.protocol === "http:" && ["localhost", "127.0.0.1"].includes(base.hostname)))
  ) {
    throw new Error("Invalid canonical auth origin");
  }
  if (env.BETTER_AUTH_SECRET.length < 32) {
    throw new Error("Auth secret missing or too short");
  }
  return base.origin;
};
const resource = (env: AuthEnv) => `${configuredOrigin(env)}/mcp`;
const sameOrigin = (request: Request, env: AuthEnv) =>
  request.headers.get("origin") === configuredOrigin(env);
const bad = (message: string, status = 400) =>
  Response.json({ error: message }, { status, headers: { "cache-control": "no-store" } });
const sessionIsFresh = (createdAt: Date) => {
  const age = Date.now() - createdAt.getTime();
  return age >= 0 && age < ownerFreshAgeSeconds * 1000;
};
const staleOwner = () =>
  Response.json(
    { error: "Sign in again with your passkey to continue", code: "SESSION_NOT_FRESH" },
    { status: 403, headers: { "cache-control": "no-store" } },
  );
const ownerJson = async (request: Request) => {
  try {
    return await readJson(request, ownerJsonLimit);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) {
      throw new FaultError(400, "Malformed JSON");
    }
    throw error;
  }
};
const ownerExists = async (env: AuthEnv) =>
  Boolean(await env.AUTH_DB.prepare("SELECT id FROM user WHERE id = ?").bind(ownerId).first());
const cookieToken = (headers: Headers | undefined) => {
  const raw = headers?.get("cookie") ?? "";
  return raw
    .split(";")
    .map((value) => value.trim())
    .find((value) => value.startsWith(`${enrollmentCookie}=`))
    ?.slice(enrollmentCookie.length + 1);
};
const enrollmentHash = async (env: AuthEnv, headers: Headers | undefined) => {
  const token = cookieToken(headers);
  if (
    token === undefined ||
    token.length !== 73 ||
    env.OWNER_ENROLLMENT_SECRET === undefined ||
    (await ownerExists(env))
  ) {
    throw new APIError("FORBIDDEN", { message: "Enrollment is not available" });
  }
  const digest = await hash(token);
  const row = await env.AUTH_DB.prepare(
    "SELECT singleton FROM board_owner_enrollment WHERE singleton = 1 AND token_hash = ? AND expires_at > ?",
  )
    .bind(digest, Date.now())
    .first();
  if (!row) {
    throw new APIError("FORBIDDEN", { message: "Enrollment is not available" });
  }
  return digest;
};

export const createBoardAuth = (env: AuthEnv) => {
  const origin = configuredOrigin(env);
  return betterAuth({
    appName: "Agent Board Preview",
    secret: env.BETTER_AUTH_SECRET,
    baseURL: origin,
    basePath: "/api/auth",
    database: env.AUTH_DB,
    trustedOrigins: [origin],
    emailAndPassword: { enabled: false },
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    session: { expiresIn: 86_400, updateAge: 3600, freshAge: ownerFreshAgeSeconds },
    plugins: [
      jwt(),
      passkey({
        rpID: new URL(origin).hostname,
        rpName: "Agent Board Preview",
        origin,
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        registration: {
          requireSession: false,
          resolveUser: async ({ ctx }) => {
            await enrollmentHash(env, ctx.headers);
            return { id: ownerId, name: "Owner", displayName: "Board owner" };
          },
          afterVerification: async ({ ctx, user }) => {
            if (user.id !== ownerId) {
              throw new APIError("FORBIDDEN", { message: "Enrollment denied" });
            }
            const session = await getAuthoritativeSessionFromCtx(ctx);
            if (session?.user.id === ownerId) {
              if (!sessionIsFresh(new Date(session.session.createdAt))) {
                throw new APIError("FORBIDDEN", {
                  message: "Sign in again with your passkey to continue",
                  code: "SESSION_NOT_FRESH",
                });
              }
              return;
            }
            const digest = await enrollmentHash(env, ctx.headers);
            const now = new Date().toISOString();
            const inserted =
              await env.AUTH_DB.prepare(`INSERT INTO user (id,name,email,emailVerified,createdAt,updatedAt)
              SELECT ?,?,?,0,?,? FROM board_owner_enrollment WHERE singleton = 1 AND token_hash = ? AND expires_at > ?
              AND NOT EXISTS (SELECT id FROM user WHERE id=?)`)
                .bind(
                  ownerId,
                  "Board owner",
                  "owner@board.invalid",
                  now,
                  now,
                  digest,
                  Date.now(),
                  ownerId,
                )
                .run();
            if (inserted.meta.changes !== 1) {
              throw new APIError("FORBIDDEN", { message: "Enrollment is already consumed" });
            }
            await env.AUTH_DB.prepare(
              "DELETE FROM board_owner_enrollment WHERE singleton = 1",
            ).run();
          },
        },
      }),
      mcp({
        loginPage: "/sign-in",
        consentPage: "/consent",
        resource: resource(env),
        scopes: [...authScopes],
        grantTypes: ["authorization_code", "refresh_token"],
        allowDynamicClientRegistration: false,
        allowUnauthenticatedClientRegistration: false,
        accessTokenExpiresIn: 300,
        refreshTokenReuseInterval: 0,
        refreshTokenExpiresIn: 86_400 * 30,
        clientPrivileges: ({ user }) => user?.id === ownerId,
      }),
    ],
  });
};

const requireFreshOwner = async (auth: ReturnType<typeof createBoardAuth>, request: Request) => {
  const session = await auth.api.getSession({
    headers: request.headers,
    query: { disableCookieCache: true },
  });
  if (session?.user.id !== ownerId) {
    return bad("Owner passkey authentication required", 401);
  }
  return sessionIsFresh(session.session.createdAt) ? null : staleOwner();
};

const bootstrap = async (request: Request, env: AuthEnv) => {
  if (
    env.OWNER_ENROLLMENT_SECRET === undefined ||
    env.OWNER_ENROLLMENT_SECRET.length < 32 ||
    (await ownerExists(env))
  ) {
    return bad("Enrollment is not available", 403);
  }
  const input = Schema.decodeUnknownOption(BootstrapInput)(await ownerJson(request));
  if (
    input._tag === "None" ||
    input.value.secret.length > 256 ||
    !equalDigest(await hash(input.value.secret), await hash(env.OWNER_ENROLLMENT_SECRET))
  ) {
    return bad("Enrollment is not available", 403);
  }
  const token = `${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const hashValue = await hash(token);
  const inserted =
    await env.AUTH_DB.prepare(`INSERT INTO board_owner_enrollment (singleton,token_hash,expires_at)
    SELECT 1,?,? WHERE NOT EXISTS (SELECT 1 FROM user WHERE id=?)
    ON CONFLICT(singleton) DO UPDATE SET token_hash=excluded.token_hash,expires_at=excluded.expires_at`)
      .bind(hashValue, Date.now() + enrollmentDurationSeconds * 1000, ownerId)
      .run();
  if (inserted.meta.changes !== 1) {
    return bad("Enrollment is not available", 403);
  }
  const secure = configuredOrigin(env).startsWith("https:") ? "; Secure" : "";
  return new Response(null, {
    status: 204,
    headers: {
      "set-cookie": `${enrollmentCookie}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${enrollmentDurationSeconds}${secure}`,
      "cache-control": "no-store",
    },
  });
};
const validRedirect = (value: string) => {
  try {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      !url.hash &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
    );
  } catch {
    return false;
  }
};
const ownerRoute = async (request: Request, env: AuthEnv, path: string) => {
  if (
    request.method !== "POST" ||
    !sameOrigin(request, env) ||
    request.headers.get("content-type")?.startsWith("application/json") !== true
  ) {
    return bad("Same-origin JSON POST required", 403);
  }
  if (path === "/owner/bootstrap") {
    return await bootstrap(request, env);
  }
  if (path !== "/owner/clients" && path !== "/owner/clients/revoke") {
    return bad("Not found", 404);
  }
  const body = await ownerJson(request);
  const auth = createBoardAuth(env);
  const denied = await requireFreshOwner(auth, request);
  if (denied !== null) {
    return denied;
  }
  if (path === "/owner/clients/revoke") {
    const input = Schema.decodeUnknownOption(RevokeInput)(body);
    if (input._tag === "None") {
      return bad("Invalid client ID");
    }
    await env.AUTH_DB.prepare("UPDATE board_client_grant SET enabled=0 WHERE client_id=?")
      .bind(input.value.clientId)
      .run();
    await auth.api.adminUpdateOAuthClient({
      headers: request.headers,
      body: { client_id: input.value.clientId, update: { disabled: true } },
    });
    return Response.json({ revoked: true }, { headers: { "cache-control": "no-store" } });
  }
  const input = Schema.decodeUnknownOption(ClientInput)(body);
  if (input._tag === "None") {
    return bad("Invalid client request");
  }
  const { actor, redirectUri, scopes } = input.value;
  if (
    !actorRegistry(env.BOARD_ACTORS).includes(actor) ||
    !validRedirect(redirectUri) ||
    scopes.length === 0 ||
    !scopes.some((scope) => scope !== "offline_access")
  ) {
    return bad("Invalid redirect or scopes");
  }
  const unique = [...new Set(scopes)];
  const client = await auth.api.adminCreateOAuthClient({
    headers: request.headers,
    body: {
      client_name: `Agent Board ${actor} (preview)`,
      redirect_uris: [redirectUri],
      scope: unique.join(" "),
      resources: [resource(env)],
      token_endpoint_auth_method: "none",
      application_type: redirectUri.startsWith("http:") ? "native" : "web",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      require_pkce: true,
      skip_consent: false,
    },
  });
  await env.AUTH_DB.prepare("INSERT INTO board_client_grant VALUES (?,?,?,?,1,?)")
    .bind(client.client_id, actor, workspace, unique.join(" "), Date.now())
    .run();
  return Response.json(
    { clientId: client.client_id, actor, resource: resource(env), scopes: unique },
    { status: 201, headers: { "cache-control": "no-store" } },
  );
};

const htmlEscape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
const htmlPage = (title: string, body: string, script: string) => {
  const nonce = crypto.randomUUID();
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><main><h1>${title}</h1>${body}<p id="status" role="status"></p></main><script nonce="${nonce}">${script}</script></html>`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
      },
    },
  );
};
const browserHelpers = `
const q=id=>document.getElementById(id);
const rpc=async(path,body)=>{const response=await fetch(path,{method:body===undefined?'GET':'POST',credentials:'same-origin',headers:{accept:'application/json',...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});if(!response.ok){const error=await response.json().catch(()=>({}));if(error?.code==='SESSION_NOT_FRESH')throw Error('Sign in again with your passkey to continue');throw Error('Request failed ('+response.status+')');}return response.status===204?{}:response.json();};
const show=message=>{q('status').textContent=message;};
const run=fn=>async()=>{try{show('Working…');await fn();}catch(error){show(String(error));}};
const signed=location.search.slice(1);
const follow=result=>{if(typeof result.url==='string'){location.assign(result.url);}else{location.assign('/owner/setup');}};
const register=async()=>{const options=await rpc('/api/auth/passkey/generate-register-options');const response=await navigator.credentials.create({publicKey:PublicKeyCredential.parseCreationOptionsFromJSON(options)});if(!response)throw Error('Registration cancelled');return rpc('/api/auth/passkey/verify-registration',{response:response.toJSON(),name:'Board passkey',createSession:true,...(signed?{oauth_query:signed}:{})});};
`;
const ownerPage = async (
  request: Request,
  env: AuthEnv,
  path: "/owner/setup" | "/sign-in" | "/consent",
) => {
  if (request.method !== "GET" || new URL(request.url).origin !== configuredOrigin(env)) {
    return bad("Invalid request", 403);
  }
  const auth = createBoardAuth(env);
  if (path === "/consent") {
    const signed = new URL(request.url).search.slice(1);
    if (!(await verifyOAuthQueryParams(signed, env.BETTER_AUTH_SECRET))) {
      return bad("Invalid authorization request", 403);
    }
    const session = await auth.api.getSession({ headers: request.headers });
    if (session?.user.id !== ownerId) {
      return bad("Owner passkey authentication required", 401);
    }
    const params = new URLSearchParams(signed);
    const client = params.get("client_id");
    const row = await env.AUTH_DB.prepare(
      "SELECT actor,scopes FROM board_client_grant WHERE client_id=? AND enabled=1",
    )
      .bind(client)
      .first<{ actor: string; scopes: string }>();
    if (!row) {
      return bad("Unknown client", 403);
    }
    const scopes = params.get("scope") ?? "";
    const approved = new Set(row.scopes.split(" "));
    if (scopes.split(" ").some((scope) => !approved.has(scope))) {
      return bad("Invalid requested scope", 403);
    }
    return htmlPage(
      "Authorize Agent Board access",
      `<p>Client: <strong>${htmlEscape(row.actor)}</strong> (synthetic preview only).</p><p>Requested scopes: ${htmlEscape(scopes)}</p><p>Callback: ${htmlEscape(params.get("redirect_uri") ?? "")}</p><p>Tokens cannot access another recipient's inbox. You can revoke this client from owner setup.</p><button id="allow">Allow this access</button> <button id="deny">Deny</button>`,
      `${browserHelpers}for(const [id,accept] of [['allow',true],['deny',false]])q(id).onclick=run(async()=>follow(await rpc('/api/auth/oauth2/consent',{accept,oauth_query:signed})));`,
    );
  }
  if (path === "/sign-in") {
    return htmlPage(
      "Agent Board sign-in",
      '<button id="login">Sign in with passkey</button><p><a href="/owner/setup">First-time owner setup</a></p>',
      `${browserHelpers}q('login').onclick=run(async()=>{const options=await rpc('/api/auth/passkey/generate-authenticate-options');const response=await navigator.credentials.get({publicKey:PublicKeyCredential.parseRequestOptionsFromJSON(options)});if(!response)throw Error('Sign-in cancelled');follow(await rpc('/api/auth/passkey/verify-authentication',{response:response.toJSON(),...(signed?{oauth_query:signed}:{})}));});`,
    );
  }
  const session = await auth.api.getSession({
    headers: request.headers,
    query: { disableCookieCache: true },
  });
  if (session?.user.id === ownerId) {
    if (!sessionIsFresh(session.session.createdAt)) {
      return htmlPage(
        "Owner sign-in required",
        '<p>Sign in again with your passkey to change credentials or OAuth grants.</p><a href="/sign-in">Sign in</a>',
        "",
      );
    }
    return htmlPage(
      "Board owner setup",
      `<p><a href="/sign-in">Sign in again</a> if this owner session expires.</p><p>Use a second passkey on a separate device or password manager for recovery.</p><button id="backup">Add recovery passkey</button><h2>Register separate OAuth client</h2><label>Agent <select id="actor">${actorRegistry(
        env.BOARD_ACTORS,
      )
        .map((actor) => `<option>${htmlEscape(actor)}</option>`)
        .join(
          "",
        )}</select></label><p><label>Exact client callback URL <input id="uri" type="url" size="45"></label></p><p>Scopes (select only what is required):</p>${authScopes.map((scope) => `<label><input type="checkbox" name="scope" value="${scope}">${scope}</label><br>`).join("")}<button id="client">Register client</button><h2>Revoke OAuth client</h2><label>Client ID <input id="revokeId"></label><button id="revoke">Revoke</button>`,
      `${browserHelpers}q('backup').onclick=run(async()=>{await register();show('Recovery passkey added');});q('client').onclick=run(async()=>{const result=await rpc('/owner/clients',{actor:q('actor').value,redirectUri:q('uri').value,scopes:[...document.querySelectorAll('input[name=scope]:checked')].map(x=>x.value)});show(JSON.stringify(result));});q('revoke').onclick=run(async()=>{await rpc('/owner/clients/revoke',{clientId:q('revokeId').value});show('Client access revoked');});`,
    );
  }
  if (await ownerExists(env)) {
    return htmlPage(
      "Owner sign-in required",
      '<p>First enrollment has already been consumed. Use your primary or recovery passkey.</p><a href="/sign-in">Sign in</a>',
      "",
    );
  }
  return htmlPage(
    "Enroll board owner",
    '<p>Enter the one-time setup secret provided privately. This preview accepts no other registration method.</p><label>One-time setup secret <input id="secret" type="password" autocomplete="off"></label><button id="enroll">Enroll passkey</button>',
    `${browserHelpers}q('enroll').onclick=run(async()=>{await rpc('/owner/bootstrap',{secret:q('secret').value});q('secret').value='';follow(await register());});`,
  );
};

const publicAuthPaths = new Set([
  "/get-session",
  "/sign-out",
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
  "/passkey/generate-authenticate-options",
  "/passkey/verify-authentication",
  "/passkey/list-user-passkeys",
  "/jwks",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/.well-known/openid-configuration",
  "/oauth2/authorize",
  "/oauth2/token",
  "/oauth2/consent",
  "/oauth2/public-client",
  "/oauth2/revoke",
  "/oauth2/continue",
  "/error",
]);
export const handleAuthRequest = async (request: Request, env: AuthEnv) => {
  const path = new URL(request.url).pathname;
  if (path === "/owner/setup" || path === "/sign-in" || path === "/consent") {
    return await ownerPage(request, env, path);
  }
  if (path.startsWith("/owner/")) {
    try {
      return await ownerRoute(request, env, path);
    } catch (error) {
      if (error instanceof FaultError) {
        return bad(error.message, error.status);
      }
      throw error;
    }
  }
  const isWellKnown = path.startsWith("/.well-known/");
  if (!path.startsWith("/api/auth/") && !isWellKnown) {
    return null;
  }
  if (new URL(request.url).origin !== configuredOrigin(env)) {
    return bad("Invalid origin", 403);
  }
  if (!isWellKnown && !publicAuthPaths.has(path.slice("/api/auth".length))) {
    return bad("Not found", 404);
  }
  const auth = createBoardAuth(env);
  if (
    (path === "/api/auth/passkey/generate-register-options" ||
      path === "/api/auth/passkey/verify-registration") &&
    (await ownerExists(env))
  ) {
    const denied = await requireFreshOwner(auth, request);
    if (denied !== null) {
      return denied;
    }
  }
  return await auth.handler(request);
};

const identityFor = async (
  env: AuthEnv,
  claims: { sub?: unknown; azp?: unknown; scope?: unknown },
) => {
  if (
    claims.sub !== ownerId ||
    typeof claims.azp !== "string" ||
    typeof claims.scope !== "string"
  ) {
    return null;
  }
  const row = await env.AUTH_DB.prepare(
    "SELECT actor,workspace,scopes FROM board_client_grant WHERE client_id=? AND enabled=1",
  )
    .bind(claims.azp)
    .first<{ actor: string; workspace: string; scopes: string }>();
  if (!row || row.workspace !== workspace) {
    return null;
  }
  const { actor } = row;
  if (!actorRegistry(env.BOARD_ACTORS).includes(actor)) {
    return null;
  }
  const registeredScopes = new Set(row.scopes.split(" "));
  const actualScopes = claims.scope.split(" ").filter((scope) => registeredScopes.has(scope));
  if (!actualScopes.some((scope) => scope.startsWith("board:"))) {
    return null;
  }
  return { clientId: claims.azp, actor, workspace: row.workspace, scopes: actualScopes };
};
export const withBoardAuth = async (
  request: Request,
  env: AuthEnv,
  handler: (identity: AuthIdentity) => Promise<Response>,
) => {
  const mcpHandler = requireMcpAuth(
    createBoardAuth(env),
    async (_request, claims) => {
      const raw = request.headers.get("authorization")?.split(" ")[1]?.split(".")[0];
      let type: unknown;
      try {
        if (raw !== undefined) {
          const header: unknown = JSON.parse(atob(raw.replaceAll("-", "+").replaceAll("_", "/")));
          if (header !== null && typeof header === "object" && "typ" in header) {
            type = header.typ;
          }
        }
      } catch {
        type = null;
      }
      const identity = type === "at+jwt" ? await identityFor(env, claims) : null;
      if (!identity) {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32_024, message: "Unrecognized client grant" },
          },
          { status: 403 },
        );
      }
      return await handler(identity);
    },
    { resource: resource(env), challengeScopes: [...boardScopes] },
  );
  return await mcpHandler(request);
};

import { strict as assert } from "node:assert";
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernTransport,
} from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { waitForCondition } from "./condition.ts";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { Schema } from "effect";
import {
  checked,
  serial,
  first,
  rpcEnvelope,
  rpcSuccess,
  rpcFailure,
  toolResult,
  toolSchemas,
  Poll,
  Subscription,
  EventCatalog,
  ToolCatalog,
  Webhook,
} from "./response.ts";

const RegistrationOptions = Schema.Struct({
  user: Schema.Struct({ id: Schema.String }),
  challenge: Schema.String,
});
const Challenge = Schema.Struct({ challenge: Schema.String });
const ClientRegistration = Schema.Struct({ clientId: Schema.String });
const Token = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optional(Schema.String),
});
const Discovery = Schema.Struct({
  supportedVersions: Schema.Array(Schema.String),
  ttlMs: Schema.Number,
  cacheScope: Schema.String,
  _meta: Schema.Record(Schema.String, Schema.Struct({ name: Schema.String })),
  capabilities: Schema.Struct({
    extensions: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }),
});
const UserSession = Schema.Struct({ user: Schema.Struct({ id: Schema.String }) });
const RecipientInput = Schema.Struct({
  properties: Schema.Struct({
    recipients: Schema.Struct({ items: Schema.Struct({ enum: Schema.Array(Schema.String) }) }),
  }),
});
const LimitData = Schema.Struct({ max: Schema.Number, retryAfterMs: Schema.Number });

const b64 = (value: Uint8Array) => Buffer.from(value).toString("base64url");
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest();
type CborValue = number | string | Buffer | ReadonlyMap<CborValue, CborValue>;
const head = (major: number, len: number) => {
  const prefix = major * 32;
  if (len < 24) {
    return Buffer.from([prefix + len]);
  }
  if (len < 256) {
    return Buffer.from([prefix + 24, len]);
  }
  return Buffer.from([prefix + 25, Math.floor(len / 256), len % 256]);
};
const cbor: (value: CborValue) => Buffer = (value) => {
  if (typeof value === "number") {
    return value >= 0 ? head(0, value) : head(1, -1 - value);
  }
  if (typeof value === "string") {
    const data = Buffer.from(value);
    return Buffer.concat([head(3, data.length), data]);
  }
  if (Buffer.isBuffer(value)) {
    return Buffer.concat([head(2, value.length), value]);
  }
  return Buffer.concat([
    head(5, value.size),
    ...Array.from(value, ([k, v]) => Buffer.concat([cbor(k), cbor(v)])),
  ]);
};
const origin = "http://localhost";
const secret = "synthetic-registration-secret-000000000000000000";
const authSecret = "synthetic-better-auth-secret-0000000000000000000000";
const authenticator = () => {
  const keyPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    keyPair,
    credentialId: randomBytes(32),
    pub: keyPair.publicKey.export({ format: "jwk" }),
    handle: null as string | null,
    counter: 0,
  };
};
const primary = authenticator();
const rpHash = sha("localhost");
const clientData = (type: string, challenge: string) =>
  Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
const registration = (options: typeof RegistrationOptions.Type, credential = primary) => {
  credential.handle = options.user.id;
  const { pub, credentialId } = credential;
  assert.ok(pub.x !== undefined && pub.x !== "");
  assert.ok(pub.y !== undefined && pub.y !== "");
  const cose = cbor(
    new Map<CborValue, CborValue>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(pub.x, "base64url")],
      [-3, Buffer.from(pub.y, "base64url")],
    ]),
  );
  const data = Buffer.concat([
    rpHash,
    Buffer.from([0x45]),
    Buffer.alloc(4),
    Buffer.alloc(16),
    Buffer.from([0, credentialId.length]),
    credentialId,
    cose,
  ]);
  const obj = cbor(
    new Map<CborValue, CborValue>([
      ["fmt", "none"],
      ["authData", data],
      ["attStmt", new Map()],
    ]),
  );
  return {
    id: b64(credentialId),
    rawId: b64(credentialId),
    type: "public-key",
    response: {
      clientDataJSON: b64(clientData("webauthn.create", options.challenge)),
      attestationObject: b64(obj),
      transports: ["internal"],
    },
    clientExtensionResults: {},
  };
};
const assertion = (options: typeof Challenge.Type, credential = primary) => {
  const { keyPair, credentialId, handle } = credential;
  const client = clientData("webauthn.get", options.challenge);
  const counter = Buffer.alloc(4);
  credential.counter += 1;
  counter.writeUInt32BE(credential.counter);
  const data = Buffer.concat([rpHash, Buffer.from([0x05]), counter]);
  const signature = sign("sha256", Buffer.concat([data, sha(client)]), keyPair.privateKey);
  return {
    id: b64(credentialId),
    rawId: b64(credentialId),
    type: "public-key",
    response: {
      clientDataJSON: b64(client),
      authenticatorData: b64(data),
      signature: b64(signature),
      userHandle: handle,
    },
    clientExtensionResults: {},
  };
};
const jar = () => new Map<string, string>();
interface RequestOptions {
  cookies?: Map<string, string>;
  body?: unknown;
  headers?: Record<string, string>;
  method?: string;
}
const request = async (
  mf: Miniflare,
  route: string,
  {
    cookies = jar(),
    body,
    headers = {},
    method = body === undefined ? "GET" : "POST",
  }: RequestOptions = {},
) => {
  const h = new Headers({ accept: "application/json", ...headers });
  if (cookies.size) {
    h.set("cookie", [...cookies].map(([k, v]) => `${k}=${v}`).join("; "));
  }
  if (body !== undefined) {
    h.set("origin", origin);
    if (!h.has("content-type")) {
      h.set("content-type", "application/json");
    }
  }
  const response = await mf.dispatchFetch(`${origin}${route}`, {
    method,
    headers: Object.fromEntries(h.entries()),
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    redirect: "manual",
  });
  for (const entry of response.headers.getSetCookie()) {
    const pair = first(entry.split(";"));
    const i = pair.indexOf("=");
    const key = pair.slice(0, i);
    const value = pair.slice(i + 1);
    if (value) {
      cookies.set(key, value);
    } else {
      cookies.delete(key);
    }
  }
  const text = await response.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, headers: response.headers, data };
};
const bridgeFetch = async (mf: Miniflare, input: string | URL, init?: RequestInit) => {
  const outgoing = new Request(input, init);
  const response = await mf.dispatchFetch(outgoing.url, {
    method: outgoing.method,
    headers: Object.fromEntries(outgoing.headers.entries()),
    ...(outgoing.body === null ? {} : { body: await outgoing.arrayBuffer() }),
    redirect: outgoing.redirect,
  });
  const reader = response.body?.getReader();
  const body =
    reader === undefined
      ? null
      : new ReadableStream<Uint8Array>({
          async pull(controller) {
            const part = await reader.read();
            if (part.done) {
              controller.close();
              reader.releaseLock();
            } else {
              const chunk: unknown = part.value;
              assert.ok(chunk instanceof Uint8Array);
              controller.enqueue(chunk);
            }
          },
          async cancel(reason: unknown) {
            await reader.cancel(reason);
            reader.releaseLock();
          },
        });
  return new Response(body, {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
  });
};
const expect = (result: Awaited<ReturnType<typeof request>>, status: number) => {
  assert.equal(result.status, status, JSON.stringify(result.data));
  return result.data;
};
const redirectUrl = (result: Awaited<ReturnType<typeof request>>) =>
  result.headers.get("location") ?? checked(Schema.Struct({ url: Schema.String }), result.data).url;
const registerClient = async (
  mf: Miniflare,
  cookies: ReturnType<typeof jar>,
  actor: string,
  scopes: string[],
) =>
  checked(
    ClientRegistration,
    expect(
      await request(mf, "/owner/clients", {
        cookies,
        body: { actor, redirectUri: "http://localhost:3001/callback", scopes },
      }),
      201,
    ),
  );
const grant = async (
  mf: Miniflare,
  cookies: ReturnType<typeof jar>,
  client: typeof ClientRegistration.Type,
  scopes: string[],
) => {
  const verifier = b64(randomBytes(32));
  const state = b64(randomBytes(16));
  const p = new URLSearchParams({
    response_type: "code",
    client_id: client.clientId,
    redirect_uri: "http://localhost:3001/callback",
    resource: `${origin}/mcp`,
    scope: scopes.join(" "),
    code_challenge: b64(sha(verifier)),
    code_challenge_method: "S256",
    state,
    prompt: "consent",
  });
  const authorization = await request(mf, `/api/auth/oauth2/authorize?${p}`, { cookies });
  const next = new URL(redirectUrl(authorization), origin);
  assert.equal(next.pathname, "/consent", JSON.stringify(authorization.data));
  const page = await request(mf, next.pathname + next.search, { cookies });
  assert.equal(page.status, 200);
  assert.match(checked(Schema.String, page.data), /Allow this access/u);
  assert.match(checked(Schema.String, page.data), /synthetic preview only/u);
  assert.match(checked(Schema.String, page.data), /localhost:3001\/callback/u);
  const tampered = new URL(next);
  tampered.searchParams.set("redirect_uri", "https://unapproved.invalid/callback");
  expect(await request(mf, tampered.pathname + tampered.search, { cookies }), 403);
  const consent = await request(mf, "/api/auth/oauth2/consent", {
    cookies,
    body: { accept: true, oauth_query: next.search.slice(1) },
  });
  const redir = new URL(redirectUrl(consent));
  assert.equal(redir.searchParams.get("state"), state);
  const code = redir.searchParams.get("code");
  assert.ok(code !== null && code !== "", JSON.stringify(consent.data));
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: client.clientId,
    redirect_uri: "http://localhost:3001/callback",
    resource: `${origin}/mcp`,
  });
  const token = checked(
    Token,
    expect(
      await request(mf, "/api/auth/oauth2/token", {
        body: params.toString(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
      }),
      200,
    ),
  );
  assert.ok(token.access_token);
  return token;
};
const rawTool = async (
  mf: Miniflare,
  token: string,
  name: keyof typeof toolSchemas,
  args: unknown,
  status: number,
) => {
  const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
  const response = await request(mf, "/mcp", {
    body,
    headers: { authorization: `Bearer ${token}` },
  });
  return expect(response, status);
};
const tool = async <K extends keyof typeof toolSchemas>(
  mf: Miniflare,
  token: string,
  name: K,
  args: unknown,
) => {
  const response = await rawTool(mf, token, name, args, 200);
  return toolResult(toolSchemas[name], response);
};
const deniedTool = async (
  mf: Miniflare,
  token: string,
  name: keyof typeof toolSchemas,
  args: unknown,
  status: number,
) => {
  const response = await rawTool(mf, token, name, args, status);
  return rpcFailure(response);
};

await test("hosted Worker: real Better Auth OAuth, legacy webhook, and modern durable recipient polling", async (t) => {
  const webhookKey = randomBytes(32);
  const webhookSecret = `whsec_${webhookKey.toString("base64")}`;
  const deliveries: { eventId: string | null; raw: string; message: string }[] = [];
  let failFirst = true;
  let delayedVerification:
    | { entered: PromiseWithResolvers<number>; release: Promise<number> }
    | undefined;
  const outbound = async (outgoingRequest: Request) => {
    const url = new URL(outgoingRequest.url);
    assert.equal(url.origin, "https://callback.invalid");
    assert.equal(url.pathname, "/actorB");
    const raw = await outgoingRequest.text();
    const payload = checked(Webhook, JSON.parse(raw));
    const eventId = outgoingRequest.headers.get("webhook-id");
    const timestamp = outgoingRequest.headers.get("webhook-timestamp");
    assert.equal(
      outgoingRequest.headers.get("webhook-signature"),
      `v1,${createHmac("sha256", webhookKey)
        .update(`${eventId}.${timestamp}.${raw}`)
        .digest("base64")}`,
    );
    if ("type" in payload) {
      if (delayedVerification !== undefined) {
        const pending = delayedVerification;
        delayedVerification = undefined;
        pending.entered.resolve(1);
        await pending.release;
      }
      return Response.json({ challenge: payload.challenge });
    }
    assert.deepEqual(Object.keys(payload.data), ["message_id"]);
    assert.equal(payload.eventId, eventId);
    assert.equal(payload.name, "message.created");
    deliveries.push({ eventId, raw, message: payload.data.message_id });
    if (failFirst) {
      failFirst = false;
      return new Response("try again", { status: 503 });
    }
    return new Response("ok");
  };
  const persistence = await mkdtemp(path.join(tmpdir(), "board-hosted-auth-"));
  const start = () =>
    new Miniflare(
      convertV4MiniflareOptions({
        resourcePersistencePath: persistence,
        name: "board-auth-test",
        modules: true,
        scriptPath: "dist/hosted.mjs",
        compatibilityDate: "2026-12-17",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: { BOARD: { className: "Board", useSQLite: true } },
        r2Buckets: ["FILES"],
        d1Databases: { AUTH_DB: "board-auth-test" },
        bindings: {
          BOARD_ACTORS: JSON.stringify(["actorA", "actorB", "actorC"]),
          AUTH_ORIGIN: origin,
          BETTER_AUTH_SECRET: authSecret,
          OWNER_ENROLLMENT_SECRET: secret,
          CALLBACKS: JSON.stringify({ actorB: "https://callback.invalid/actorB" }),
        },
        outboundService: outbound,
        unsafeInspectDurableObjects: true,
        telemetry: { enabled: false },
        host: "127.0.0.1",
      }),
    );
  let mf = start();
  try {
    const db = await mf.getD1Database("AUTH_DB");
    const sql = await readFile("test/migrations/synthetic-auth.sql", "utf-8");
    const statements = sql
      .replaceAll(/^--.*$/gmu, "")
      .split(";")
      .map((x) => x.trim())
      .filter(Boolean);
    await serial(statements, async (statement) => await db.prepare(statement).run());
    const cookies = jar();
    assert.match(
      checked(Schema.String, expect(await request(mf, "/owner/setup", { cookies }), 200)),
      /Enroll board owner/u,
    );
    assert.match(
      checked(Schema.String, expect(await request(mf, "/sign-in", { cookies }), 200)),
      /Sign in with passkey/u,
    );
    expect(await request(mf, "/owner/unknown", { cookies }), 403);
    const missing = await request(mf, "/mcp", {
      body: { jsonrpc: "2.0", id: 1, method: "initialize" },
    });
    assert.equal(missing.status, 401);
    assert.match(missing.headers.get("www-authenticate") ?? "", /resource_metadata/u);
    expect(await request(mf, "/.well-known/oauth-protected-resource/mcp"), 200);
    expect(await request(mf, "/.well-known/oauth-authorization-server/api/auth"), 200);
    expect(
      await request(mf, "/owner/clients", {
        body: {
          actor: "actorA",
          redirectUri: "https://example.invalid/",
          scopes: ["board:read"],
        },
      }),
      401,
    );
    expect(await request(mf, "/owner/bootstrap", { cookies, body: { secret: "wrong" } }), 403);
    await t.test(
      "owner bootstrap rejects malformed and oversized JSON before enrollment",
      async () => {
        const malformed = await request(mf, "/owner/bootstrap", { body: "{" });
        const oversized = await request(mf, "/owner/bootstrap", {
          body: { secret: "x".repeat(9000) },
        });
        const invalidUtf8 = await mf.dispatchFetch(`${origin}/owner/bootstrap`, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: Buffer.concat([Buffer.from('{"secret":"wrong"}'), Buffer.from([0xc3, 0x28])]),
        });
        assert.deepEqual([malformed.status, oversized.status, invalidUtf8.status], [400, 413, 400]);
      },
    );
    expect(
      await request(mf, "/api/auth/sign-up/email", {
        body: { email: "stranger@example.invalid", password: "notavailable", name: "stranger" },
      }),
      404,
    );
    expect(
      await request(mf, "/api/auth/sign-in/email", {
        body: { email: "stranger@example.invalid", password: "notavailable" },
      }),
      404,
    );
    expect(
      await request(mf, "/api/auth/oauth2/register", {
        body: { redirect_uris: ["https://stranger.invalid/"] },
      }),
      404,
    );
    expect(await request(mf, "/api/auth/passkey/generate-register-options", { cookies }), 403);
    expect(await request(mf, "/owner/bootstrap", { cookies, body: { secret } }), 204);
    const enrollmentOptions = checked(
      RegistrationOptions,
      expect(await request(mf, "/api/auth/passkey/generate-register-options", { cookies }), 200),
    );
    expect(
      await request(mf, "/api/auth/passkey/verify-registration", {
        cookies,
        body: { response: registration(enrollmentOptions), createSession: true },
      }),
      200,
    );
    expect(await request(mf, "/owner/bootstrap", { body: { secret } }), 403);
    expect(await request(mf, "/api/auth/sign-out", { cookies, body: {} }), 200);
    const signIn = jar();
    const challenge = checked(
      Challenge,
      expect(
        await request(mf, "/api/auth/passkey/generate-authenticate-options", { cookies: signIn }),
        200,
      ),
    );
    expect(
      await request(mf, "/api/auth/passkey/verify-authentication", {
        cookies: signIn,
        body: { response: assertion(challenge) },
      }),
      200,
    );
    const all = ["board:read", "board:send"];
    const actorA = await registerClient(mf, signIn, "actorA", all);
    const recovery = authenticator();
    await t.test(
      "stale but valid owner session cannot change credentials or OAuth grants",
      async () => {
        const staleCookies = new Map(signIn);
        const recoveryOptions = checked(
          RegistrationOptions,
          expect(
            await request(mf, "/api/auth/passkey/generate-register-options", {
              cookies: staleCookies,
            }),
            200,
          ),
        );
        await db
          .prepare("UPDATE session SET createdAt=? WHERE userId=?")
          .bind(new Date(Date.now() - 301_000).toISOString(), "board-owner")
          .run();
        const staleSession = checked(
          UserSession,
          expect(await request(mf, "/api/auth/get-session", { cookies: staleCookies }), 200),
        );
        assert.equal(
          staleSession.user.id,
          "board-owner",
          "old session remains valid but is not fresh",
        );
        const setup = expect(await request(mf, "/owner/setup", { cookies: staleCookies }), 200);
        assert.match(checked(Schema.String, setup), /Sign in again with your passkey/u);
        assert.doesNotMatch(checked(Schema.String, setup), /Register separate OAuth client/u);
        const attemptedGrant = await request(mf, "/owner/clients", {
          cookies: staleCookies,
          body: {
            actor: "actorC",
            redirectUri: "http://localhost:3001/callback",
            scopes: ["board:read"],
          },
        });
        const attemptedRecovery = await request(mf, "/api/auth/passkey/verify-registration", {
          cookies: new Map(staleCookies),
          body: { response: registration(recoveryOptions, recovery), createSession: true },
        });
        const attemptedOptions = await request(mf, "/api/auth/passkey/generate-register-options", {
          cookies: new Map(staleCookies),
        });
        const attemptedRevoke = await request(mf, "/owner/clients/revoke", {
          cookies: staleCookies,
          body: { clientId: actorA.clientId },
        });
        assert.deepEqual(
          [
            attemptedGrant.status,
            attemptedRecovery.status,
            attemptedOptions.status,
            attemptedRevoke.status,
          ],
          [403, 403, 403, 403],
        );
        assert.equal(
          checked(
            Schema.Struct({ total: Schema.Number }),
            await db.prepare("SELECT count(*) AS total FROM passkey").first(),
          ).total,
          1,
        );
        assert.equal(
          checked(
            Schema.Struct({ enabled: Schema.Number }),
            await db
              .prepare("SELECT enabled FROM board_client_grant WHERE client_id=?")
              .bind(actorA.clientId)
              .first(),
          ).enabled,
          1,
        );
      },
    );
    expect(await request(mf, "/api/auth/sign-out", { cookies: signIn, body: {} }), 200);
    const fresh = checked(
      Challenge,
      expect(
        await request(mf, "/api/auth/passkey/generate-authenticate-options", { cookies: signIn }),
        200,
      ),
    );
    expect(
      await request(mf, "/api/auth/passkey/verify-authentication", {
        cookies: signIn,
        body: { response: assertion(fresh) },
      }),
      200,
    );
    const backup = authenticator();
    const backupOptions = checked(
      RegistrationOptions,
      expect(
        await request(mf, "/api/auth/passkey/generate-register-options", { cookies: signIn }),
        200,
      ),
    );
    expect(
      await request(mf, "/api/auth/passkey/verify-registration", {
        cookies: signIn,
        body: { response: registration(backupOptions, backup), createSession: true },
      }),
      200,
    );
    expect(await request(mf, "/api/auth/sign-out", { cookies: signIn, body: {} }), 200);
    const backupChallenge = checked(
      Challenge,
      expect(
        await request(mf, "/api/auth/passkey/generate-authenticate-options", { cookies: signIn }),
        200,
      ),
    );
    expect(
      await request(mf, "/api/auth/passkey/verify-authentication", {
        cookies: signIn,
        body: { response: assertion(backupChallenge, backup) },
      }),
      200,
    );
    await t.test("fresh owner client routes reject malformed and oversized JSON", async () => {
      expect(await request(mf, "/owner/clients", { cookies: signIn, body: "{" }), 400);
      expect(
        await request(mf, "/owner/clients/revoke", {
          cookies: signIn,
          body: { clientId: "x".repeat(9000) },
        }),
        413,
      );
      expect(
        await request(mf, "/owner/clients", {
          cookies: signIn,
          body: {
            actor: "intruder",
            redirectUri: "http://localhost:3001/callback",
            scopes: ["board:read"],
          },
        }),
        400,
      );
    });
    const actorB = await registerClient(mf, signIn, "actorB", [
      "board:read",
      "board:events",
      "offline_access",
    ]);
    const actorC = await registerClient(mf, signIn, "actorC", ["board:read", "board:events"]);
    const observedAccess_token1 = await grant(mf, signIn, actorA, all);
    const actorAToken = observedAccess_token1.access_token;
    const actorBGrant = await grant(mf, signIn, actorB, [
      "board:read",
      "board:events",
      "offline_access",
    ]);
    const actorBToken = actorBGrant.access_token;
    const observedAccess_token2 = await grant(mf, signIn, actorC, ["board:read", "board:events"]);
    const actorCToken = observedAccess_token2.access_token;
    assert.ok(actorBGrant.refresh_token !== undefined && actorBGrant.refresh_token !== "");
    const malformed = Uint8Array.from([
      ...Buffer.from(
        '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"send_message","arguments":{"key":"invalid-utf8","kind":"note","recipients":["actorB"],"text":"',
      ),
      0xff,
      ...Buffer.from('"}}}'),
    ]);
    const invalid = await mf.dispatchFetch(`${origin}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${actorAToken}`, "content-type": "application/json" },
      body: malformed,
    });
    assert.equal(invalid.status, 400);
    assert.equal(rpcFailure(await invalid.json()).message, "invalid request");
    assert.deepEqual(await tool(mf, actorBToken, "list_inbox", {}), []);
    const modern = async (
      token: string,
      method: string,
      params: Record<string, unknown> = {},
      overrides: Record<string, string> = {},
    ) =>
      await request(mf, "/mcp", {
        headers: {
          authorization: `Bearer ${token}`,
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
          ...overrides,
        },
        body: {
          jsonrpc: "2.0",
          id: 10,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {
                extensions: { "io.modelcontextprotocol/events": {} },
              },
            },
          },
        },
      });
    const poll = async (
      token: string,
      cursor: string | null,
      options: Record<string, unknown> = {},
      status = 200,
    ) =>
      expect(
        await modern(token, "events/poll", {
          name: "message.created",
          arguments: {},
          cursor,
          ...options,
        }),
        status,
      );
    const discovery = rpcSuccess(
      Discovery,
      expect(await modern(actorBToken, "server/discover"), 200),
    );
    assert.ok(discovery.supportedVersions.includes("2026-07-28"));
    assert.equal(discovery.ttlMs, 0);
    assert.equal(discovery.cacheScope, "private");
    assert.equal(
      discovery._meta["io.modelcontextprotocol/serverInfo"]?.name,
      "agent-board-preview",
    );
    assert.deepEqual(discovery.capabilities.extensions?.["io.modelcontextprotocol/events"], {});
    assert.equal(
      rpcSuccess(Discovery, expect(await modern(actorAToken, "server/discover"), 200)).capabilities
        .extensions,
      undefined,
    );
    assert.deepEqual(
      first(rpcSuccess(EventCatalog, expect(await modern(actorBToken, "events/list"), 200)).events)
        .delivery,
      ["poll"],
    );
    const legacyCatalog = expect(
      await request(mf, "/mcp", {
        headers: { authorization: `Bearer ${actorBToken}` },
        body: { jsonrpc: "2.0", id: 1, method: "events/list" },
      }),
      200,
    );
    assert.deepEqual(first(rpcSuccess(EventCatalog, legacyCatalog).events).delivery, ["webhook"]);
    const legacyPoll = expect(
      await request(mf, "/mcp", {
        headers: { authorization: `Bearer ${actorBToken}` },
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "events/poll",
          params: { name: "message.created", arguments: {}, cursor: null },
        },
      }),
      404,
    );
    assert.equal(rpcFailure(legacyPoll).code, -32_601);
    assert.equal(
      rpcFailure(
        expect(
          await modern(
            actorBToken,
            "events/poll",
            { name: "message.created", arguments: {} },
            { "mcp-name": "wrong" },
          ),
          400,
        ),
      ).code,
      -32_020,
    );
    const unsupported = expect(
      await modern(actorBToken, "events/subscribe", {
        name: "message.created",
        arguments: {},
        delivery: { mode: "webhook" },
      }),
      200,
    );
    assert.equal(rpcFailure(unsupported).code, -32_026);
    assert.equal(rpcFailure(await poll(actorAToken, null, {}, 403)).code, -32_024);
    const initial = rpcSuccess(Poll, await poll(actorBToken, null));
    assert.deepEqual(initial.events, []);
    assert.ok(initial.cursor.startsWith("v1."));
    assert.equal(initial.nextPollMs, 30_000);
    const actorCInitial = rpcSuccess(Poll, await poll(actorCToken, null));
    assert.equal(rpcFailure(await poll(actorCToken, initial.cursor)).code, -32_602);
    assert.equal(rpcFailure(await poll(actorBToken, "v99.bad.cursor")).code, -32_602);
    assert.equal(rpcFailure(await poll(actorBToken, "x".repeat(513))).code, -32_602);
    const last = initial.cursor.at(-1);
    assert.equal(
      rpcFailure(await poll(actorBToken, initial.cursor.slice(0, -1) + (last === "A" ? "B" : "A")))
        .code,
      -32_602,
    );
    const omitted = rpcSuccess(
      Poll,
      expect(await modern(actorBToken, "events/poll", { name: "message.created" }), 200),
    );
    assert.deepEqual(omitted.events, []);
    assert.ok(omitted.cursor);
    assert.equal(
      rpcFailure(
        expect(
          await modern(
            actorBToken,
            "events/poll",
            { name: "message.created", arguments: {} },
            { "mcp-method": "events/list" },
          ),
          400,
        ),
      ).code,
      -32_020,
    );
    const wrongVersion = expect(
      await modern(
        actorBToken,
        "events/poll",
        { name: "message.created", arguments: {} },
        { "mcp-protocol-version": "2025-11-25" },
      ),
      400,
    );
    assert.equal(rpcFailure(wrongVersion).code, -32_020);

    assert.equal(
      rpcFailure(await poll(actorBToken, initial.cursor, { arguments: { unrecognized: true } }))
        .code,
      -32_602,
    );
    assert.equal(
      rpcFailure(await poll(actorBToken, initial.cursor, { name: "nonexistent" })).code,
      -32_023,
    );
    assert.equal(
      rpcFailure(await poll(actorBToken, initial.cursor, { maxEvents: 0 })).code,
      -32_602,
    );
    const another = await registerClient(mf, signIn, "actorB", ["board:read", "board:events"]);
    const observedAccess_token3 = await grant(mf, signIn, another, ["board:read", "board:events"]);
    const anotherToken = observedAccess_token3.access_token;
    assert.equal(rpcFailure(await poll(anotherToken, initial.cursor)).code, -32_602);
    const quiet = rpcSuccess(Poll, await poll(actorBToken, initial.cursor));
    assert.deepEqual(quiet.events, []);
    assert.equal(quiet.cursor, initial.cursor);

    const subscribe = async (url: string, token = actorBToken) =>
      await request(mf, "/mcp", {
        headers: { authorization: `Bearer ${token}` },
        body: {
          jsonrpc: "2.0",
          id: 10,
          method: "events/subscribe",
          params: {
            name: "message.created",
            arguments: {},
            delivery: { mode: "webhook", url, secret: webhookSecret },
            cursor: null,
          },
        },
      });
    expect(await subscribe("http://127.0.0.1/admin"), 403);
    expect(await subscribe("https://callback.invalid/actorC"), 403);
    expect(await subscribe("https://callback.invalid/actorB", actorCToken), 403);
    const storageBefore = await mf.unsafeGetDurableObjectStorage("board-auth-test", "Board", {
      name: "preview",
    });
    await storageBefore.exec(
      "INSERT INTO subscriptions VALUES (?,?,?,?,?,?)",
      "sub-actorB",
      "actorB",
      webhookSecret,
      "https://callback.invalid/actorB",
      Date.now() + 60_000,
      actorB.clientId,
    );
    const entered = Promise.withResolvers<number>();
    const release = Promise.withResolvers<number>();
    delayedVerification = {
      entered,
      release: release.promise,
    };
    const refreshing = subscribe("https://callback.invalid/actorB");
    await entered.promise;
    const remove = await request(mf, "/mcp", {
      headers: { authorization: `Bearer ${actorBToken}` },
      body: {
        jsonrpc: "2.0",
        id: 10,
        method: "events/unsubscribe",
        params: { id: "sub-actorB" },
      },
    });
    expect(remove, 200);
    const recreation = rpcSuccess(
      Subscription,
      expect(await subscribe("https://callback.invalid/actorB"), 200),
    ).id;
    assert.notEqual(recreation, "sub-actorB");
    release.resolve(1);
    expect(await refreshing, 409);
    const observedMap4 = await storageBefore.exec(
      "SELECT id FROM subscriptions WHERE actor=? AND client_id=?",
      "actorB",
      actorB.clientId,
    );
    assert.deepEqual(
      observedMap4.map((row) => row.id),
      [recreation],
    );
    const originalSubscription = rpcSuccess(
      Subscription,
      expect(await subscribe("https://callback.invalid/actorB"), 200),
    ).id;
    const unsubscribe = async (token: string, id: string) =>
      await request(mf, "/mcp", {
        headers: { authorization: `Bearer ${token}` },
        body: { jsonrpc: "2.0", id: 10, method: "events/unsubscribe", params: { id } },
      });
    expect(await unsubscribe(anotherToken, originalSubscription), 404);
    const independentSubscription = rpcSuccess(
      Subscription,
      expect(await subscribe("https://callback.invalid/actorB", anotherToken), 200),
    ).id;
    assert.notEqual(independentSubscription, originalSubscription);
    expect(await unsubscribe(actorBToken, independentSubscription), 404);
    expect(await unsubscribe(anotherToken, independentSubscription), 200);
    const catalog = expect(
      await request(mf, "/mcp", {
        headers: { authorization: `Bearer ${actorAToken}` },
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      }),
      200,
    );
    assert.deepEqual(
      checked(
        RecipientInput,
        rpcSuccess(ToolCatalog, catalog).tools.find((item) => item.name === "send_message")
          ?.inputSchema,
      ).properties.recipients.items.enum,
      ["actorA", "actorB", "actorC"],
    );
    await deniedTool(
      mf,
      actorAToken,
      "send_message",
      {
        key: "invalid-recipient",
        kind: "note",
        text: "not a real actor",
        recipients: ["intruder"],
      },
      400,
    );
    const sdk = new Client({ name: "board-conformance-client", version: "1.0.0" });
    try {
      const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${actorBToken}` } },
        fetch: async (endpoint, init) => await bridgeFetch(mf, endpoint, init),
      });
      await sdk.connect(transport);
      const list = await sdk.listTools();
      assert.ok(list.tools.some((item) => item.name === "list_inbox"));
      assert.ok(!list.tools.some((item) => item.name === "send_message"));
      const inbox = await sdk.callTool({ name: "list_inbox", arguments: {} });
      assert.equal(Boolean(inbox.structuredContent), true);
    } finally {
      await sdk.close();
    }
    const file = await tool(mf, actorAToken, "upload_attachment", {
      title: "proof.txt",
      text: "synthetic attachment",
    });
    await deniedTool(mf, actorBToken, "get_attachment", { id: file.id }, 404);
    const input = {
      key: "auth-test",
      kind: "note",
      text: "synthetic only",
      recipients: ["actorB"],
      attachments: [file.id],
    };
    const message = await tool(mf, actorAToken, "send_message", input);
    const observedText5 = await tool(mf, actorBToken, "read_message", { id: message.id });
    assert.equal(observedText5.text, "synthetic only");
    await waitForCondition(() => deliveries.length >= 2, 10_000);
    assert.equal(deliveries.length, 2, "hosted fetch retry should arrive");
    assert.equal(first(deliveries, 0).eventId, first(deliveries, 1).eventId);
    assert.equal(first(deliveries, 0).raw, first(deliveries, 1).raw);
    assert.equal(first(deliveries, 0).message, message.id);
    assert.ok(!first(deliveries, 0).raw.includes("synthetic only"));
    const firstPoll = rpcSuccess(Poll, await poll(actorBToken, initial.cursor));
    assert.equal(firstPoll.events.length, 1);
    assert.equal(first(firstPoll.events).eventId, first(deliveries, 0).eventId);
    assert.deepEqual(first(firstPoll.events).data, { message_id: message.id });
    const retried = rpcSuccess(Poll, await poll(actorBToken, initial.cursor));
    assert.deepEqual(retried.events, firstPoll.events);
    const events = new EventsClientExtension();
    const modernSdk = new ModernClient(
      { name: "board-events-contract", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" }, extensions: [events] },
    );
    try {
      const transport = new ModernTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${actorBToken}` } },
        fetch: async (endpoint, init) => await bridgeFetch(mf, endpoint, init),
      });
      await modernSdk.connect(transport);
      assert.equal(events.supported, true);
      const eventList = await events.list();
      assert.deepEqual(first(eventList.events).delivery, ["poll"]);
      const subscription = await events.subscribe({
        name: "message.created",
        arguments: {},
        cursor: initial.cursor,
        delivery: "poll",
      });
      const iterator = subscription[Symbol.asyncIterator]();
      const occurrence = await iterator.next();
      assert.equal(occurrence.done, false);
      const event = checked(Schema.Struct({ eventId: Schema.String }), occurrence.value);
      assert.equal(event.eventId, first(firstPoll.events).eventId);
      if (iterator.return === undefined) {
        throw new Error("Missing SDK iterator return");
      }
      await iterator.return();
    } finally {
      await modernSdk.close();
    }

    await deniedTool(mf, actorCToken, "read_message", { id: message.id }, 404);
    await deniedTool(mf, actorCToken, "get_attachment", { id: file.id }, 404);
    const observedText6 = await tool(mf, actorBToken, "get_attachment", { id: file.id });
    assert.equal(observedText6.text, "synthetic attachment");
    const ack = await tool(mf, actorBToken, "acknowledge", { id: message.id });
    assert.deepEqual(await tool(mf, actorBToken, "acknowledge", { id: message.id }), ack);
    await mf.dispose();
    mf = start();
    assert.deepEqual(
      rpcSuccess(Poll, await poll(actorBToken, initial.cursor)).events,
      firstPoll.events,
    );
    assert.deepEqual(rpcSuccess(Poll, await poll(actorBToken, firstPoll.cursor)).events, []);
    const observedText7 = await tool(mf, actorBToken, "read_message", { id: message.id });
    assert.equal(observedText7.text, "synthetic only");
    const observedText8 = await tool(mf, actorBToken, "get_attachment", { id: file.id });
    assert.equal(observedText8.text, "synthetic attachment");
    assert.deepEqual(await tool(mf, actorBToken, "acknowledge", { id: message.id }), ack);
    assert.deepEqual(await tool(mf, actorAToken, "send_message", input), {
      id: message.id,
      repeated: true,
    });
    await deniedTool(
      mf,
      actorBToken,
      "send_message",
      { key: "denied", kind: "note", text: "no", recipients: ["actorA"] },
      403,
    );
    failFirst = true;
    const queued = await tool(mf, actorAToken, "send_message", {
      key: "revocation-queued",
      kind: "note",
      text: "revocation retry fixture",
      recipients: ["actorB"],
    });
    await waitForCondition(() => deliveries.length >= 3, 5000);
    assert.equal(deliveries.length, 3);
    assert.equal(first(deliveries, 2).message, queued.id);
    expect(
      await request(mf, "/owner/clients/revoke", {
        cookies: signIn,
        body: { clientId: actorB.clientId },
      }),
      200,
    );
    await deniedTool(mf, actorBToken, "read_message", { id: message.id }, 403);
    assert.equal(rpcFailure(await poll(actorBToken, firstPoll.cursor, {}, 403)).code, -32_024);
    const after = await tool(mf, actorAToken, "send_message", {
      key: "after-revoke",
      kind: "note",
      text: "revoked callback must not get metadata",
      recipients: ["actorB"],
    });
    const storage = await mf.unsafeGetDurableObjectStorage("board-auth-test", "Board", {
      name: "preview",
    });
    await waitForCondition(
      async () => {
        const pending = await storage.exec(
          "SELECT status FROM deliveries WHERE message IN (?,?)",
          queued.id,
          after.id,
        );
        return pending.length > 0 && pending.every((row) => row.status !== "pending");
      },
      8000,
      50,
    );
    const rows = await storage.exec(
      "SELECT message,status FROM deliveries WHERE message IN (?,?) ORDER BY message",
      queued.id,
      after.id,
    );
    assert.equal(
      rows.find((row) => row.message === queued.id)?.status,
      "expired",
      JSON.stringify(rows),
    );
    assert.ok(
      rows.every((row) => row.status === "expired"),
      JSON.stringify(rows),
    );
    assert.equal(
      deliveries.length,
      3,
      "revocation must stop both a queued retry and new deliveries",
    );
    const expected: string[] = [];
    await serial(
      Array.from({ length: 105 }, (_, index) => index),
      async (i) => {
        const sent = await tool(mf, actorAToken, "send_message", {
          key: `actorC-${i}`,
          kind: "note",
          text: `private actorC fixture ${i}`,
          recipients: ["actorC"],
        });
        expected.push(sent.id);
      },
    );
    const page = rpcSuccess(
      Poll,
      await poll(actorCToken, actorCInitial.cursor, { maxEvents: 10_000 }),
    );
    assert.equal(page.events.length, 100);
    assert.equal(page.hasMore, true);
    const page2 = rpcSuccess(Poll, await poll(actorCToken, page.cursor, { maxEvents: 2 }));
    assert.equal(page2.events.length, 2);
    assert.equal(page2.hasMore, true);
    const page3 = rpcSuccess(Poll, await poll(actorCToken, page2.cursor, { maxEvents: 2 }));
    const page4 = rpcSuccess(Poll, await poll(actorCToken, page3.cursor, { maxEvents: 2 }));
    assert.deepEqual(
      [...page.events, ...page2.events, ...page3.events, ...page4.events].map(
        (x) => x.data.message_id,
      ),
      expected,
    );
    assert.equal(page4.hasMore, false);
    assert.equal(rpcSuccess(Poll, await poll(actorCToken, page4.cursor)).events.length, 0);
    await storage.exec(
      "UPDATE event_log SET created_at=? WHERE actor=?",
      Date.now() - 8 * 24 * 60 * 60 * 1000,
      "actorC",
    );
    const gap = rpcSuccess(Poll, await poll(actorCToken, actorCInitial.cursor));
    assert.equal(gap.truncated, true);
    assert.deepEqual(gap.events, []);
    const observedLength9 = await tool(mf, actorCToken, "list_inbox", {});
    assert.equal(observedLength9.length, 105);
    const recent = await tool(mf, actorAToken, "send_message", {
      key: "actorC-recent",
      kind: "note",
      text: "new after floor",
      recipients: ["actorC"],
    });
    const recovered = rpcSuccess(Poll, await poll(actorCToken, gap.cursor));
    assert.deepEqual(
      recovered.events.map((x) => x.data.message_id),
      [recent.id],
    );
    assert.equal(recovered.truncated, false);
    const findLimit: (remaining: number) => Promise<ReturnType<typeof rpcFailure>> = async (
      remaining,
    ) => {
      if (remaining === 0) {
        throw new Error("No rate limit after 25 attempts");
      }
      const result = await poll(actorCToken, recovered.cursor);
      if (rpcEnvelope(result).error !== undefined) {
        return rpcFailure(result);
      }
      assert.deepEqual(rpcSuccess(Poll, result).events, []);
      return await findLimit(remaining - 1);
    };
    const limited = await findLimit(25);
    assert.equal(limited.code, -32_025);
    assert.equal(checked(LimitData, limited.data).max, 20);
    assert.ok(checked(LimitData, limited.data).retryAfterMs > 0);
    const broadcast = await tool(mf, actorAToken, "send_message", {
      key: "all-agents",
      kind: "note",
      text: "broadcast",
      recipients: [],
      topic: "all-agents",
    });
    const observedMap10 = await storage.exec(
      "SELECT actor FROM recipients WHERE message=? ORDER BY actor",
      broadcast.id,
    );
    assert.deepEqual(
      observedMap10.map((row) => row.actor),
      ["actorB", "actorC"],
    );
    const refresh = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: actorB.clientId,
      refresh_token: actorBGrant.refresh_token,
      resource: `${origin}/mcp`,
    });
    const refreshed = await request(mf, "/api/auth/oauth2/token", {
      body: refresh.toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    assert.ok(refreshed.status === 400 || refreshed.status === 401, JSON.stringify(refreshed.data));
  } finally {
    await mf.dispose();
    await rm(persistence, { recursive: true, force: true });
  }
});

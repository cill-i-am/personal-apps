import { inSequence } from "./test-sequence.ts";
import { mountSmoke } from "./browser-host.ts";
import { files } from "./ci/schema.mjs";
import { html as resourceHtml } from "./dist/resource.ts";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { initialLoad, project } from "./cutover.ts";
import headless from "@sparticuz/chromium";
import { Miniflare } from "miniflare";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { hashPassword } from "better-auth/crypto";
import { createHash, randomBytes } from "node:crypto";
import { decodeJwt, createLocalJWKSet, jwtVerify } from "jose";
import assert from "node:assert/strict";
import { Store } from "./store.ts";
import { seedBoard, statements, discoveryMailbox } from "./worker.fixture.ts";
import { chromium } from "playwright";

import { rpcResult, authorizationCode } from "./ci/rpc.mjs";

import { z } from "zod";

const text = z.string();
const toolsList = z.looseObject({
  tools: z.array(
    z.looseObject({
      name: text,
      _meta: z.looseObject({ ui: z.looseObject({ resourceUri: text }).optional() }).optional(),
    }),
  ),
});
const item = z.looseObject({ id: text, merchant: text });
const listResult = z.looseObject({ structuredContent: z.looseObject({ parcels: z.array(item) }) });
const detailResult = z.looseObject({
  structuredContent: z.looseObject({ parcel: item }),
  content: z.array(z.looseObject({ text })),
});
const resourceResult = z.object({
  contents: z.array(z.object({ uri: text, text, mimeType: text })),
});
const origin = "https://parcels.example.invalid";
const resource = `${origin}/mcp`;
const redirect = "https://client.example.invalid/cb";
const rand = () => randomBytes(32).toString("base64url");
const pw = rand();
const opts = {
  modules: [{ type: "ESModule", path: "dist/worker.js" }],
  compatibilityDate: "2026-05-01",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: ["DB"],
  bindings: {
    ORIGIN: origin,
    AUTH_SECRET: rand(),
    OWNER: "home",
    CLIENT: "synthetic",
    SECRET: rand(),
    VAULT: rand(),
  },
  d1Persist: mkdtempSync(`${tmpdir()}/parcel-test-`),
};
let mf = new Miniflare(opts);
const req = async (path, init = {}) =>
  await mf.dispatchFetch(origin + path, { redirect: "manual", ...init });
try {
  let db = await mf.getD1Database("DB");
  await inSequence(files, async (f) => {
    await db.exec(readFileSync(`migrations/${f}`, "utf-8").replaceAll(/\n+/gu, "\n"));
  });
  const sql = statements(() => db);
  const ts = Date.now();
  await inSequence(["home", "other", "outsider"], async (id) => {
    await sql(
      "INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,1,?,?)",
      id,
      id,
      `${id}@example.invalid`,
      ts,
      ts,
    );
    await sql(
      "INSERT INTO account(id,accountId,providerId,userId,password,createdAt,updatedAt) VALUES(?,?,'credential',?,?,?,?)",
      id,
      id,
      id,
      await hashPassword(pw),
      ts,
      ts,
    );
    if (id !== "outsider") {
      await sql("INSERT INTO members VALUES(?,?,'owner')", id, id);
    }
  });
  const scopes = ["parcel:read", "parcel:write", "parcel:admin"];
  await sql(
    "INSERT INTO oauthResource(id,identifier,name,allowedScopes,disabled) VALUES('r',?,'Tracker',?,0)",
    resource,
    JSON.stringify(scopes),
  );
  await inSequence(["app", "reader"], async (client) => {
    await sql(
      "INSERT INTO oauthClient(id,clientId,disabled,skipConsent,scopes,name,redirectUris,tokenEndpointAuthMethod,applicationType,grantTypes,responseTypes,requirePKCE) VALUES(?,?,0,0,?,'Demo',?,'none','native','[\"authorization_code\"]','[\"code\"]',1)",
      client,
      client,
      JSON.stringify(client === "reader" ? scopes.slice(0, 1) : scopes),
      JSON.stringify([redirect]),
    );
    await sql(
      "INSERT INTO oauthClientResource(id,clientId,resourceId) VALUES(?,?,?)",
      client,
      client,
      resource,
    );
  });
  const unauth = await req("/mcp", { method: "POST" });
  assert.equal(unauth.status, 401);
  const challenge = unauth.headers.get("www-authenticate");
  const path = "/.well-known/oauth-protected-resource/mcp";
  assert.equal(challenge, `Bearer resource_metadata="${origin + path}", scope="parcel:read"`);
  const metadataResponse = await req(path);
  const metadata = z
    .object({ resource: text, authorization_servers: z.array(text).min(1) })
    .parse(await metadataResponse.json());
  assert.equal(metadata.resource, resource);
  console.log("resource", metadata.authorization_servers);
  const [issuer] = metadata.authorization_servers;
  const discovery = await req(`/.well-known/oauth-authorization-server${new URL(issuer).pathname}`);
  const disc = z.object({ issuer: text, jwks_uri: text }).parse(await discovery.json());
  assert.equal(disc.issuer, issuer);
  const login = async (user, client = "app", scope = "parcel:read parcel:write", wrong = false) => {
    const headers = { "Content-Type": "application/json", Origin: origin };
    const sign = await req("/api/auth/sign-in/email", {
      method: "POST",
      headers,
      body: JSON.stringify({ email: `${user}@example.invalid`, password: pw }),
    });
    if (!sign.ok) {
      throw new Error(`login ${sign.status}`);
    }
    const [cookie] = sign.headers.get("set-cookie").split(";");
    const verifier = rand();
    const state = rand();
    const q = new URLSearchParams({
      client_id: client,
      redirect_uri: redirect,
      scope,
      response_type: "code",
      resource,
      state,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    const auth = await req(`/api/auth/oauth2/authorize?${q}`, {
      headers: { cookie },
    });
    const dest =
      auth.headers.get("location") ??
      z.object({ url: text.optional() }).parse(await auth.clone().json()).url;
    if (dest === undefined || dest === "") {
      throw new Error(`authorize ${auth.status}`);
    }
    const u = new URL(dest, origin);
    if (u.pathname !== "/consent") {
      throw new Error(
        `unexpected ${u.pathname} ${u.searchParams.get("error")} ${u.searchParams.get(
          "error_description",
        )}`,
      );
    }
    const consent = await req("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { ...headers, cookie },
      body: JSON.stringify({ accept: true, oauth_query: u.search.slice(1) }),
    });
    const result = z
      .looseObject({ url: text.optional(), code: text.optional() })
      .parse(await consent.json());
    if (result.url === undefined || result.url === "") {
      throw new Error(`consent ${consent.status} ${result.code} ${Object.keys(result).join(",")}`);
    }
    const code = authorizationCode(result.url, redirect, state);
    const token = await req("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: client,
        redirect_uri: redirect,
        resource,
        grant_type: "authorization_code",
        code_verifier: wrong ? rand() : verifier,
      }).toString(),
    });
    const data = z
      .looseObject({
        access_token: text.optional(),
        error: text.optional(),
        error_description: text.optional(),
      })
      .parse(await token.json());
    if (wrong) {
      assert.equal(token.status, 400);
      assert.equal(data.error, "invalid_grant");
      assert.equal(data.error_description, "code verification failed");
      for (const key of ["access_token", "refresh_token", "id_token"]) {
        assert.ok(!(key in data));
      }
      return null;
    }
    if (!token.ok || data.access_token === undefined || data.access_token === "") {
      throw new Error(`token ${token.status} ${data.error} ${data.error_description}`);
    }
    const claims = z
      .object({ iss: text, aud: z.union([text, z.array(text)]), exp: z.number(), iat: z.number() })
      .parse(decodeJwt(data.access_token));
    assert.equal(claims.iss, issuer);
    assert.ok([claims.aud].flat().includes(resource));
    assert.ok(Number.isFinite(claims.iat) && Number.isFinite(claims.exp));
    const lifetime = claims.exp - claims.iat;
    assert.ok(lifetime > 0 && lifetime <= 900);
    return data.access_token;
  };
  const owner = await login("home");
  assert.ok(typeof owner === "string" && owner.length > 0);
  const jwksResponse = await req(new URL(disc.jwks_uri).pathname);
  const jwks = createLocalJWKSet(await jwksResponse.json());
  await jwtVerify(owner, jwks, { issuer, audience: resource });
  await assert.rejects(jwtVerify(owner, jwks, { issuer: `${origin}/wrong`, audience: resource }), {
    code: "ERR_JWT_CLAIM_VALIDATION_FAILED",
  });
  await assert.rejects(jwtVerify(owner, jwks, { issuer, audience: `${origin}/wrong` }), {
    code: "ERR_JWT_CLAIM_VALIDATION_FAILED",
  });
  await assert.rejects(
    jwtVerify(owner, jwks, {
      issuer,
      audience: resource,
      currentDate: new Date((z.object({ exp: z.number() }).parse(decodeJwt(owner)).exp + 1) * 1000),
    }),
    { code: "ERR_JWT_EXPIRED" },
  );
  console.log("JWT verified. Wrong issuer, wrong audience and simulated expiry rejected.");
  const modern = await req("/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner}`,
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "inspector",
            version: "1",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const modernData = toolsList.parse(await rpcResult(modern, 5, "tools/list"));
  assert.ok(modernData.tools.some((tool) => tool.name === "list_parcels"));
  console.log("MCP 2026-07-28 tools/list OK");
  const outsider = await login("outsider", "reader", "parcel:read");
  const reqResult = await req("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${outsider}` },
  });
  assert.equal(reqResult.status, 403);
  const reqResult2 = await req("/connect", {
    method: "POST",
    headers: { Origin: origin, Authorization: `Bearer ${owner}` },
  });
  assert.equal(reqResult2.status, 403);
  const reqResult3 = await req("/mcp", {
    method: "POST",
    headers: {
      Origin: "https://untrusted.invalid",
      Authorization: `Bearer ${owner}`,
    },
  });
  assert.equal(reqResult3.status, 403);
  const reqResult4 = await req("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${rand()}` },
  });
  assert.equal(reqResult4.status, 401);
  const email = "new@example.invalid";
  const signup = await req("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", Origin: origin },
    body: JSON.stringify({ name: "Test", email, password: pw }),
  });
  assert.equal(signup.status, 400);
  const jsonResult = z.object({ code: text }).parse(await signup.json());
  assert.equal(jsonResult.code, "EMAIL_PASSWORD_SIGN_UP_DISABLED");
  assert.equal(await db.prepare("SELECT id FROM user WHERE email=?").bind(email).first(), null);
  console.log("Nonmember, POST /connect, untrusted origin, invalid token and signup rejected.");

  const reader = await login("other", "reader", "parcel:read");
  await login("outsider", "app", "parcel:read", true);
  console.log("PKCE accepted the valid verifier and rejected the wrong verifier.");
  const store = new Store({ DB: db }, "home");
  const { book } = await store.load();
  seedBoard(book.rows);
  assert.equal(await initialLoad(store, book.rows), 4);
  await assert.rejects(async () => await initialLoad(store, book.rows), {
    message: "Destination already populated",
  });
  assert.throws(() => project(book.rows.map((r) => ({ ...r, dataset: "synthetic" }))), {
    message: "Review normalized source shape",
  });
  console.log(
    "Synthetic migration readback: four personal records, one return. Replay and fixture contamination refused.",
  );
  await assert.rejects(store.save(book, 0), { _tag: "Conflict" });
  const retry = new Store(store.env, "retry");
  await sql(
    "INSERT INTO ledger(tenant, version, body) VALUES(?, 7, ?)",
    "retry",
    JSON.stringify(book),
  );
  const snapshot = await retry.load();
  assert.equal(JSON.stringify(snapshot.book), JSON.stringify(book));
  await assert.rejects(retry.save(snapshot.book, 6), { _tag: "Conflict" });
  await db.exec(
    "CREATE TRIGGER fail_retry BEFORE UPDATE ON ledger WHEN OLD.tenant = 'retry' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;",
  );
  try {
    await assert.rejects(retry.save(snapshot.book, 7), { _tag: "StorageFailure" });
  } finally {
    await db.exec("DROP TRIGGER fail_retry");
  }
  assert.deepEqual(await retry.load(), snapshot);
  assert.equal(await retry.save(snapshot.book, 7), 8);
  assert.deepEqual(await retry.load(), { book: snapshot.book, version: 8 });
  const clock = Math.floor(Date.now() / 1000);
  const rules = new Map([["robot@example.invalid", "IKEA"]]);
  const get = discoveryMailbox(clock);
  await store.reconcile(get, rules, clock);
  const loadResult = await store.load();
  const first = loadResult.book;
  assert.equal(first.rows.length, 5);
  assert.equal(first.outbox.length, 1);
  assert.equal(Object.keys(first.state.candidates).length, 1);
  assert.equal(Object.keys(first.state.review).length, 1);
  const parcel = first.rows.find((row) => row.orderId === "DEMO-77");
  assert.equal(parcel?.merchant, "IKEA");
  assert.deepEqual(Object.values(first.state.candidates), [
    { name: "Example Express", source: "IKEA" },
  ]);
  assert.equal(Object.values(first.state.review)[0].reason, "unknown_carrier");
  const event = parcel.events.at(-1);
  assert.equal(event.status, "ordered");
  assert.deepEqual(first.outbox[0], {
    id: event.id,
    parcel: parcel.id,
    kind: "parcel.status_changed",
    status: "ordered",
    at: event.at,
  });
  await mf.dispose();

  mf = new Miniflare(opts);
  db = await mf.getD1Database("DB");
  const restarted = new Store({ DB: db }, "home");
  const reconcileResult = await restarted.reconcile(get, rules, clock + 2);
  assert.equal(reconcileResult.processed, 0);
  const loadResult2 = await restarted.load();
  assert.equal(loadResult2.book.outbox.length, 1);
  console.log("D1 cold restart, dedupe, discovery and outbox OK");
  const rpc = async (token, method, params = {}) => {
    assert.ok(typeof method === "string");
    const r = await req("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return await rpcResult(r, 1, method);
  };
  const init = await rpc(owner, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "lab", version: "1" },
  });
  console.log("MCP initialized", z.object({ protocolVersion: text }).parse(init).protocolVersion);
  const tools = toolsList.parse(await rpc(owner, "tools/list"));
  const names = (result) =>
    toolsList
      .parse(result)
      .tools.map((tool) => tool.name)
      .toSorted();
  const readTools = ["get_parcel", "list_parcels"];
  assert.deepEqual(names(tools), [...readTools, "review_parcel"]);
  assert.deepEqual(names(await rpc(reader, "tools/list")), readTools);
  await assert.rejects(
    rpc(reader, "tools/call", {
      name: "review_parcel",
      arguments: { key: "0".repeat(64) },
    }),
    { code: -32_602, message: "tools/call RPC Tool review_parcel not found" },
  );
  const list = { name: "list_parcels", arguments: {} };
  const data = listResult.parse(await rpc(owner, "tools/call", list));
  assert.equal(data.structuredContent.parcels.length, 5);
  const rpcResult2 = listResult.parse(await rpc(reader, "tools/call", list));
  assert.equal(rpcResult2.structuredContent.parcels.length, 0);
  const timeline = async (token, id) => {
    assert.ok(typeof id === "string");
    return await rpc(token, "tools/call", { name: "get_parcel", arguments: { id } });
  };
  await inSequence(data.structuredContent.parcels, async (itemRow) => {
    const detail = detailResult.parse(await timeline(owner, itemRow.id));
    assert.deepEqual(detail.structuredContent, { parcel: itemRow });
    assert.deepEqual(JSON.parse(detail.content[0].text), itemRow);
    assert.deepEqual(await timeline(reader, itemRow.id), {
      isError: true,
      content: [{ type: "text", text: "Unknown parcel" }],
    });
  });
  const other = new Store({ DB: db }, "other");
  const separate = await other.load();
  const twin = { ...first.rows[0], merchant: "Other workspace" };
  separate.book.rows.push(twin);
  await other.save(separate.book, separate.version);
  const timelineResult = await timeline(reader, twin.id);
  assert.equal(detailResult.parse(timelineResult).structuredContent.parcel.merchant, twin.merchant);
  const timelineResult2 = await timeline(owner, twin.id);
  assert.equal(
    detailResult.parse(timelineResult2).structuredContent.parcel.merchant,
    first.rows[0].merchant,
  );
  const damaged = new Store({ DB: db }, "damaged");
  const original = JSON.stringify(twin);
  const mismatch = `${original.slice(0, -1)},"id":"different"}`;
  await inSequence(
    ['{"rows":{}}', `{"rows":[${original},]}`, `{"rows":[${mismatch}]}`],
    async (body) => {
      await sql(
        "INSERT OR REPLACE INTO ledger(tenant, version, body) VALUES(?, 1, ?)",
        "damaged",
        body,
      );
      await assert.rejects(damaged.parcel(twin.id), { _tag: "StorageFailure" });
    },
  );
  const uri = tools.tools.find((t) => t.name === "list_parcels")._meta.ui.resourceUri;
  const { contents } = resourceResult.parse(await rpc(owner, "resources/read", { uri }));
  assert.equal(contents.length, 1);
  assert.equal(contents[0].uri, uri);
  const [{ text: html, mimeType }] = contents;
  assert.equal(mimeType, RESOURCE_MIME_TYPE);
  assert.equal(html, resourceHtml);
  console.log("MCP tool scopes and isolation OK", mimeType);
  const browser = await chromium.launch(
    process.platform === "darwin"
      ? { channel: "chrome" }
      : {
          executablePath: await headless.executablePath(),
          args: headless.args,
          headless: true,
        },
  );
  try {
    const page = await browser.newPage({
      viewport: { width: 680, height: 820 },
    });
    page.setDefaultTimeout(4500);
    page.on("pageerror", (e) => {
      process.exitCode = 1;
      console.log("UI error", e.message.slice(0, 100));
    });
    await page.exposeFunction(
      "call",
      async (params) =>
        await rpc(
          owner,
          "tools/call",
          z.object({ name: text, arguments: z.record(text, z.unknown()).optional() }).parse(params),
        ),
    );
    await page.route("https://host.invalid/", async (route) => {
      await route.fulfill({ contentType: "text/html", body: "<html></html>" });
    });
    await page.goto("https://host.invalid/");
    await page.setContent(
      '<style>body{margin:0}iframe{width:100%;height:100%;border:0}</style><iframe sandbox="allow-scripts"></iframe>',
    );
    await page.evaluate(mountSmoke, { source: html, data });
    const frame = page.frameLocator("iframe");
    await frame.getByText("North Studio").click();
    await frame
      .locator("article")
      .filter({ hasText: "North Studio" })
      .locator("li")
      .filter({ hasText: "· ordered" })
      .waitFor();
    await page.screenshot({ path: "dist/parcels.png" });
    await page.evaluate(() => {
      document.querySelector("iframe").contentWindow.postMessage(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/host-context-changed",
          params: { theme: "dark" },
        },
        "*",
      );
    });
    await frame.locator("html[data-theme=dark]").waitFor();
    await page.setViewportSize({ width: 375, height: 740 });
    await frame.getByText("Returns", { exact: true }).click();
    await frame
      .locator("article")
      .filter({ hasText: "Birch & Co" })
      .locator("small")
      .filter({ hasText: "· Return" })
      .waitFor();
    assert.equal(await frame.locator("article").count(), 1);
    await frame.getByText(/Review ·/u).click();
    await frame.getByText("Example Express").waitFor();
    await page.screenshot({ path: "dist/review.png" });
    await frame.getByText("Refresh", { exact: true }).click();
    await frame.getByText(/Could not complete/u).waitFor();
    await frame.getByText(/Review ·/u).click();
    await frame.getByText("Example Express").waitFor();

    await frame.getByText("Acknowledge").click();
    await frame.getByText("Nothing pending").waitFor();
    console.log("Effect UI rendered and interactions passed");
  } finally {
    await browser.close();
  }
} finally {
  try {
    await mf?.dispose();
  } finally {
    rmSync(opts.d1Persist, { recursive: true, force: true });
  }
}

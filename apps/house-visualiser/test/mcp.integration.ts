import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock } from "node:test";

import {
  Client,
  ProtocolError,
  ProtocolErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { assertTestCoverage, testPaths } from "@xstate/test";
import * as S from "effect/Schema";

import { serveMcp } from "../server/mcp";
import { active, authenticateMcp, issueGrant } from "../server/mcp-access";
import { kitchenApp } from "../server/mcp-app";
import { revisionStorage } from "../server/storage";
import { wideLight, singleLight, squareLight } from "./synthetic.fixture";
import { mcpAccess } from "./mcp-model";
import {
  account,
  create,
  grant,
  objectKeys,
  project,
  publish,
  workerFiles,
} from "./worker.fixture";
import type { Lab, Project } from "./worker.fixture";

const path = "/api/mcp";
const ticket = S.decodeUnknownSync(
  S.Struct({
    access_token: S.NonEmptyString,
    token_type: S.Literal("Bearer"),
    expires_in: S.Literal(600),
    scope: S.Literal("design:read"),
  }),
  { onExcessProperty: "error" },
);

const scope = function scope(p: Project) {
  return {
    workspaceId: p.workspace,
    addressId: p.address,
    designId: p.design,
    scope: "design:read",
  };
};
const requestGrant = async function requestGrant(lab: Lab, cookie: string, p: Project) {
  return await fetch(`${lab.origin}${path}/access`, {
    method: "POST",
    headers: { Cookie: cookie, Origin: lab.origin, "Content-Type": "application/json" },
    body: JSON.stringify(scope(p)).padEnd(1024),
  });
};
const authorize = async function authorize(lab: Lab, cookie: string, p: Project) {
  const response = await requestGrant(lab, cookie, p);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  return ticket(await response.json()).access_token;
};

export const connect = async function connect(
  lab: Pick<Lab, "origin">,
  token: string,
  send: typeof fetch = fetch,
) {
  const client = new Client(
    { name: "house-check", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(path, lab.origin), {
      fetch: send,
      requestInit: { headers: { Authorization: `Bearer ${token}` }, redirect: "error" },
    }),
  );
  return client;
};

const protocol = async function protocol(
  lab: Lab,
  token: string,
  first: string,
  second: string,
  foreign: string,
  sibling: string,
  sameAddress: string,
) {
  let delivered = false;
  const client = await connect(lab, token, async (input, init) => {
    if (new Headers(init?.headers).get("mcp-name") !== "publish_revision") {
      return await fetch(input, init);
    }
    assert.ok(typeof init?.body === "string");
    const body = init.body.padEnd(16_384);
    assert.equal(Buffer.byteLength(body), 16_384);
    const response = await fetch(input, { ...init, body });
    delivered = true;
    return response;
  });
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).toSorted(), ["compare_kitchens", "list_revisions"]);
    for (const t of tools) {
      assert.equal(t.annotations?.readOnlyHint, true);
      assert.equal(t.annotations?.destructiveHint, false);
      assert.equal(t.annotations?.openWorldHint, false);
      assert.ok(t.outputSchema);
    }
    const uri = "ui://house/kitchen.html";
    assert.deepEqual(tools.find((t) => t.name === "compare_kitchens")?._meta?.ui, {
      resourceUri: uri,
    });
    const resource = await client.readResource({ uri });
    assert.equal(resource.contents.length, 1);
    const [content] = resource.contents;
    assert.ok(content);
    assert.equal(content.mimeType, "text/html;profile=mcp-app");
    assert.ok("text" in content && content.text === kitchenApp);
    const result = await client.callTool({
      name: "compare_kitchens",
      arguments: { revisionId: first, compareTo: second },
    });
    assert.equal(result.isError, false);
    const common = { floor: 49, longest: 2, total: 3, reach: 4, vertical: 2 };
    assert.deepEqual(result.structuredContent, {
      revisions: [
        { number: 1, grossNewM2: 49, kitchen: { ...common, overhead: 1 } },
        { number: 2, grossNewM2: 49, kitchen: { ...common, overhead: 2 } },
      ],
    });
    assert.doesNotMatch(
      JSON.stringify(result),
      /PRIVATE|@example|workspaceId|publisherId|\.json|walls|slabs|cookie|token/iu,
    );
    const compare = async (id: string) =>
      await client.callTool({
        name: "compare_kitchens",
        arguments: { revisionId: first, compareTo: id },
      });
    const cross = await compare(foreign);
    const missing = await compare(randomUUID());
    assert.equal(cross.isError, true);
    assert.deepEqual(cross, missing);

    assert.deepEqual(await compare(sibling), missing);
    assert.deepEqual(await compare(sameAddress), missing);
    const single = await client.callTool({
      name: "compare_kitchens",
      arguments: { revisionId: first },
    });
    assert.equal(single.isError, false);
    assert.deepEqual(single.structuredContent, {
      revisions: [{ number: 1, grossNewM2: 49, kitchen: { ...common, overhead: 1 } }],
    });
    assert.equal(cross.structuredContent, undefined);
    assert.doesNotMatch(
      JSON.stringify(cross),
      /PRIVATE|@example|\.json|kitchen|grossNewM2|stack/iu,
    );
    const invalidParameters: number = ProtocolErrorCode.InvalidParams;
    await assert.rejects(
      client.callTool({ name: "publish_revision", arguments: {} }),
      (error) =>
        error instanceof ProtocolError &&
        error.code === invalidParameters &&
        error.message === "Tool 'publish_revision' not found",
    );
    assert.equal(delivered, true);
    const invalid = await client.callTool({
      name: "list_revisions",
      arguments: { workspaceId: randomUUID() },
    });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.structuredContent, undefined);
    assert.match(JSON.stringify(invalid.content), /excess property/iu);
    const bad = await client.callTool({
      name: "compare_kitchens",
      arguments: { revisionId: "../invalid" },
    });
    assert.equal(bad.isError, true);
    assert.equal(bad.structuredContent, undefined);
  } finally {
    await client.close();
  }
};

const boundary = async function boundary(
  lab: Lab,
  cookie: string,
  token: string,
  one: Project,
  two: Project,
) {
  const access = `${lab.origin}${path}/access`;
  const api = `${lab.origin}${path}`;
  const auth = { Authorization: `Bearer ${token}` };
  const json = { "content-type": "application/json" };
  const from = { Cookie: cookie, Origin: lab.origin };
  const attempt = async (
    url: string,
    headers: Record<string, string>,
    body: unknown,
    status: number,
  ) => {
    const response = await fetch(url, {
      headers: { ...json, ...headers },
      body: JSON.stringify(body),
      method: "POST",
    });
    assert.equal(response.status, status);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    if (status === 401 && url === api) {
      assert.match(response.headers.get("www-authenticate") ?? "", /^Bearer /u);
    }
    assert.doesNotMatch(await response.text(), /access_token|session_token|PRIVATE|@example/iu);
  };
  await attempt(access, { Origin: lab.origin }, scope(one), 401);
  await attempt(access, { Cookie: cookie }, scope(one), 403);
  await attempt(access, { ...from, Origin: "https://other.invalid" }, scope(one), 403);
  await attempt(access, from, scope(two), 404);
  await attempt(access, from, "a".repeat(1023), 413);
  await attempt(access, { ...from, "content-type": "text/plain" }, {}, 415);
  await attempt(access, from, { ...scope(one), addressId: two.address }, 404);
  await attempt(access, from, { ...scope(one), scope: "design:write" }, 400);
  await attempt(access, from, { ...scope(one), role: "owner" }, 400);
  await attempt(api, {}, {}, 401);
  await attempt(api, from, {}, 401);
  await attempt(api, { ...auth, ...from }, {}, 401);
  await attempt(api, { Authorization: `Bearer ${token}a` }, {}, 401);
  await attempt(api, { ...auth, Origin: "https://other.invalid" }, {}, 403);
  await attempt(`${api}?extra=1`, auth, {}, 400);
  await attempt(api, auth, "a".repeat(16_383), 413);
  await attempt(api, { ...auth, "content-type": "text/plain" }, {}, 415);
  await attempt(`${lab.origin}/api/workspaces`, auth, {}, 403);
  await attempt(`${lab.origin}/api/workspaces`, { ...auth, Origin: lab.origin }, {}, 401);
  const get = await fetch(api, { headers: auth });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("Allow"), "POST");
};

const listing = S.decodeUnknownSync(
  S.Struct({
    revisions: S.Array(S.Struct({ id: S.String, number: S.Int, createdAt: S.Int })),
    nextBefore: S.NullOr(S.Int),
  }),
  { onExcessProperty: "error" },
);
const list = async function list(client: Client, before?: number) {
  const result = await client.callTool({
    name: "list_revisions",
    arguments: before === undefined ? {} : { before },
  });
  assert.equal(result.isError, false);
  assert.ok(JSON.stringify(result).length < 4096);
  assert.doesNotMatch(
    JSON.stringify(result),
    /PRIVATE|publisher|@example|workspace|address|token/iu,
  );
  return listing(result.structuredContent);
};

const isolation = async function isolation(
  lab: Lab,
  ownerToken: string,
  otherToken: string,
  first: string,
  foreign: string,
) {
  const a = await connect(lab, ownerToken);
  const b = await connect(lab, otherToken);
  try {
    const [page, other] = await Promise.all([list(a), list(b)]);
    assert.deepEqual(
      page.revisions.map((r) => r.number),
      [11, 10, 9, 8, 7, 6, 5, 4, 3, 2],
    );
    assert.equal(page.nextBefore, 2);
    const last = await list(a, page.nextBefore);
    assert.equal(last.nextBefore, null);
    assert.deepEqual(
      last.revisions.map((r) => r.id),
      [first],
    );
    assert.deepEqual(
      other.revisions.map((r) => r.id),
      [foreign],
    );
    const hidden = await b.callTool({ name: "compare_kitchens", arguments: { revisionId: first } });
    assert.equal(hidden.isError, true);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
};
const grantBounds = async function grantBounds(lab: Lab, id: string, design: Project) {
  const sid = await lab.db
    .prepare("SELECT id FROM session WHERE user_id = ?")
    .bind(id)
    .first<string>("id");
  assert.ok(sid !== null);
  const env = { DB: lab.db, APP_ORIGIN: lab.origin };
  const now = Math.floor(Date.now() / 1000);
  const signed = {
    ...scope(design),
    scope: "design:read" as const,
    sub: id,
    sid,
    aud: lab.origin + path,
    exp: now + 600,
  };
  assert.equal(await active(env, signed), true);
  assert.equal(await active(env, { ...signed, exp: now }), false);
  assert.equal(await active(env, { ...signed, aud: "https://other.invalid/api/mcp" }), false);
  assert.equal(await active(env, { ...signed, sid: randomUUID() }), false);
  return sid;
};

const timedGrant = async function timedGrant(
  lab: Lab,
  design: Project,
  owner: Awaited<ReturnType<typeof account>>,
  sid: string,
) {
  const env = {
    DB: lab.db,
    APP_ORIGIN: lab.origin,
    HOUSE_STAGE: "local",
    BETTER_AUTH_SECRET: randomUUID(),
  };
  const now = Math.floor(Date.now() / 1000) * 1000;
  mock.timers.enable({ apis: ["Date"], now });
  try {
    const request = new Request(`${lab.origin}${path}/access`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: lab.origin },
      body: JSON.stringify(scope(design)),
    });
    const issued = await issueGrant(request, env, {
      id: owner.id,
      name: "mcp-owner",
      email: owner.credentials.email,
      emailVerified: true,
      sessionId: sid,
    });
    assert.equal(issued.status, 200);
    const token = ticket(await issued.json()).access_token;
    const bearer = new Request(lab.origin + path, {
      headers: { Authorization: `Bearer ${token}` },
    });
    mock.timers.setTime(now + 599_000);
    const accepted = await authenticateMcp(bearer, env);
    assert.ok(accepted);
    assert.equal(accepted.exp, now / 1000 + 600);
    mock.timers.setTime(now + 600_000);
    assert.ok(
      (await authenticateMcp(bearer, env)) === null,
      "Grant exceeded the advertised lifetime",
    );
    assert.equal(await active(env, { ...accepted, exp: accepted.exp + 1 }), true);
    await owner.send(design.drawing, 200);
    return { env, token };
  } finally {
    mock.timers.reset();
  }
};

const expireDuringComparison = async function expireDuringComparison(
  lab: Lab,
  issued: Awaited<ReturnType<typeof timedGrant>>,
  first: string,
  second: string,
) {
  const files = revisionStorage(await workerFiles(lab));
  let expire = false;
  let changed = 0;
  const client = await connect(lab, issued.token, async (url, init) => {
    const request = new Request(url, init);
    const selected = await authenticateMcp(request, issued.env);
    assert.ok(selected);
    return await serveMcp(request, {
      grant: selected,
      env: issued.env,
      storage: {
        async get(key) {
          const document = await files.get(key);
          if (expire && key[2] === second) {
            const result = await lab.db
              .prepare("UPDATE session SET expires_at = 0 WHERE id = ? AND user_id = ?")
              .bind(selected.sid, selected.sub)
              .run();
            changed += result.meta.changes;
          }
          return document;
        },
      },
    });
  });
  const compare = async (id: string) =>
    await client.callTool({
      name: "compare_kitchens",
      arguments: { revisionId: first, compareTo: id },
    });
  try {
    const control = await compare(second);
    assert.equal(control.isError, false);
    assert.match(JSON.stringify(control.structuredContent), /grossNewM2/u);
    const missing = await compare(randomUUID());
    assert.equal(missing.isError, true);
    expire = true;
    const blocked = await compare(second);
    assert.equal(changed, 1);
    assert.deepEqual(blocked, missing);
    assert.equal(blocked.structuredContent, undefined);
    assert.doesNotMatch(JSON.stringify(blocked), /kitchen|grossNewM2/iu);
  } finally {
    await client.close();
  }
};

export const mcpChecks = async function mcpChecks(lab: Lab) {
  const owner = await account(lab, "mcp-owner");
  const other = await account(lab, "mcp-other");
  const one = await project(owner, "PRIVATE A");
  const two = await project(other, "PRIVATE B");
  const first = await publish(owner, one, {
    ...singleLight,
    name: "PRIVATE A",
    source: "PRIVATE source",
  });
  const second = await publish(owner, one, wideLight);
  const foreign = await publish(other, two, { ...squareLight, name: "PRIVATE B" });
  const sibling = await publish(owner, await project(owner, "PRIVATE C"), squareLight);
  const design = await create(owner, one.designs, { name: "Side room" });
  const drawing = `${one.designs}/${design}`;
  const nearby = await publish(
    owner,
    { ...one, design, drawing, revisions: `${drawing}/revisions` },
    squareLight,
  );
  const direct = await owner.send(`${drawing}/revisions/${nearby.id}`, 200);
  assert.partialDeepStrictEqual(direct, { ...nearby, document: squareLight });
  const sid = await grantBounds(lab, owner.id, one);
  const token = await authorize(lab, owner.cookie(), one);
  const otherToken = await authorize(lab, other.cookie(), two);
  const before = await objectKeys(lab);
  await boundary(lab, owner.cookie(), token, one, two);
  await protocol(lab, token, first.id, second.id, foreign.id, sibling.id, nearby.id);
  const scoped = await connect(lab, token);
  try {
    const visible = await list(scoped);
    assert.deepEqual(
      visible.revisions.map((r) => r.id),
      [second.id, first.id],
    );
  } finally {
    await scoped.close();
  }
  assert.deepEqual(await objectKeys(lab), before);
  await Promise.all(Array.from({ length: 9 }, async () => await publish(owner, one, singleLight)));
  await isolation(lab, token, otherToken, first.id, foreign.id);
  const issued = await timedGrant(lab, one, owner, sid);
  await expireDuringComparison(lab, issued, first.id, second.id);
  await owner.send(one.drawing, 401);
};

const remoteStatus = async function remoteStatus(client: Client | undefined) {
  if (!client) {
    return null;
  }
  try {
    await list(client);
    return 200;
  } catch (error) {
    if (error instanceof SdkHttpError) {
      return error.status;
    }
    throw error;
  }
};

const newReview = async function newReview(lab: Lab) {
  const owner = await account(lab, randomUUID());
  const reader = await account(lab, randomUUID());
  const design = await project(owner, "Scope");
  const shared = await publish(owner, design, singleLight);
  const invite = await create(owner, `${design.drawing}/invitations`, {
    email: reader.credentials.email,
  });
  const assertGrantDenied = async function assertGrantDenied() {
    const response = await requestGrant(lab, reader.cookie(), design);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "NotFound" });
  };
  await assertGrantDenied();
  let client: Client | undefined;
  return {
    async send(event: { type: string }) {
      switch (event.type) {
        case "ACCEPT": {
          await reader.send(`${grant(invite)}/accept`, 200, {});
          break;
        }
        case "AUTHORIZE": {
          client = await connect(lab, await authorize(lab, reader.cookie(), design));
          const visible = await list(client);
          assert.ok(visible.revisions[0]);
          assert.equal(visible.revisions[0].id, shared.id);
          break;
        }
        case "REVOKE": {
          await owner.send(`${grant(invite)}/revoke`, 200, {});
          await assertGrantDenied();
          break;
        }
        case "SIGN_OUT": {
          await reader.send("/api/auth/sign-out", 200, {});
          break;
        }
        case "EXPIRE": {
          await lab.db
            .prepare("UPDATE session SET expires_at = 0 WHERE user_id = ?")
            .bind(reader.id)
            .run();
          break;
        }
        case "UNVERIFY": {
          await lab.db
            .prepare("UPDATE user SET email_verified = 0 WHERE id = ?")
            .bind(reader.id)
            .run();
          break;
        }
        default: {
          assert.fail("Unexpected event");
        }
      }
    },
    async read() {
      const r = await fetch(lab.origin + design.drawing, { headers: { cookie: reader.cookie() } });
      await r.arrayBuffer();
      return [r.status, await remoteStatus(client)];
    },
    async dispose() {
      await client?.close();
    },
  };
};

export const accessPaths = async function accessPaths(lab: Lab) {
  const projection: Record<string, (number | null)[]> = {
    pending: [404, null],
    shared: [200, null],
    connected: [200, 200],
    signedOut: [401, 401],
    expired: [401, 401],
    unverified: [403, 401],
    revoked: [404, 401],
  };
  const { coverage, results } = await testPaths(mcpAccess, {
    sut: {
      create: async () => await newReview(lab),
      projectModel: (s) => projection[s.value],
    },
  });
  assertTestCoverage(coverage, {
    stateNodes: 1,
    transitions: 1,
    unknown: "fail",
    sutComparisons: 1,
  });
  assert.equal(results.length, 4);
  assert.equal(coverage.sutComparisons, 16);
};

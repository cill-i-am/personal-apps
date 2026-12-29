import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { drizzle } from "drizzle-orm/d1";

import { localWorker } from "../scripts/runtime.mts";
import { revisionStorage } from "../server/storage";
import { readRevision } from "../server/tenancy";
import worker from "../server/worker";
import { wideLight, singleLight, squareLight } from "./synthetic.fixture";
import { accessPaths, mcpChecks } from "./mcp.integration";
import {
  account,
  client,
  create,
  grant,
  listing,
  objectKeys,
  project,
  publish,
  root,
  workerFiles,
} from "./worker.fixture";
import type { Client, Lab, Project } from "./worker.fixture";

const noAssets = () => assert.fail("Health check attempted asset access");

const deploymentMetadata = async function deploymentMetadata(lab: Lab) {
  const origin = "https://house.example.test";
  const revision = "ab12".repeat(10);
  const files = await workerFiles(lab);
  const check = async (stage: string, value: string, available: boolean) => {
    const response = await worker.fetch(new Request(`${origin}/api/health`), {
      APP_ORIGIN: origin,
      BETTER_AUTH_SECRET: randomUUID(),
      HOUSE_STAGE: stage,
      HOUSE_REVISION: value,
      DB: lab.db,
      FILES: files,
      ASSETS: { fetch: noAssets, connect: noAssets },
    });
    assert.equal(response.status, available ? 200 : 503);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.deepEqual(
      await response.json(),
      available ? { stage, revision: value, ok: true } : { error: "Unavailable" },
    );
  };
  await check("production", revision, true);
  await check("production", revision.slice(1), false);
  await check("production", revision.toUpperCase(), false);
  await check("production", "production", false);
  await check("unrecognized", revision, false);
  await check("staging", "local", false);
  await check("local", "staging", false);
  await check("staging", "staging", true);
};

const readiness = async function readiness(lab: Lab) {
  const guest = client(lab);
  const path = "/api/health";
  const ready = { stage: "local", revision: "local", ok: true };
  const unavailable = { error: "Unavailable" };
  const response = await fetch(lab.origin + path);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(await response.json(), ready);
  await guest.send(path, 405, {});
  await guest.send(path, 403, undefined, { Origin: "https://other.invalid" });
  await guest.send(`${path}?extra=1`, 400);
  await guest.send(`${path}/other`, 401);
  assert.deepEqual(await objectKeys(lab), []);
  await lab.files.put("_health/reserved", "fixture");
  try {
    assert.deepEqual(await guest.send(path, 503), unavailable);
  } finally {
    await lab.files.delete("_health/reserved");
  }
  assert.deepEqual(await guest.send(path, 200), ready);
  await lab.db.prepare("ALTER TABLE revision_notification RENAME TO missing").run();
  try {
    assert.deepEqual(await guest.send(path, 503), unavailable);
  } finally {
    await lab.db.prepare("ALTER TABLE missing RENAME TO revision_notification").run();
  }
  assert.deepEqual(await guest.send(path, 200), ready);
};

const sessionLifecycle = async function sessionLifecycle(lab: Lab) {
  const guest = client(lab);
  assert.equal(await guest.send("/api/auth/get-session", 200), null);
  await guest.send(root, 401);
  const testUser = { name: "Fixture", email: "sample@example.test", password: randomUUID() };
  await guest.send("/api/auth/sign-up/email", 400, { ...testUser, emailVerified: true });
  await guest.send("/api/auth/sign-up/email", 400, {
    ...testUser,
    email: "sample@example.invalid",
  });
  await guest.send("/api/auth/sign-up/email", 403, testUser, { Origin: "https://other.invalid" });
  await guest.send("/api/auth/sign-up/email", 413, { ...testUser, name: "a".repeat(4097) });
  const media = { "Content-Type": "Application/JSON; charset=utf-8" };
  const failed = { error: "AuthRequestFailed" };
  const checkAuthLimit = async function checkAuthLimit(path: string, limit: number) {
    assert.deepEqual(await guest.send(path, 400, "a".repeat(limit - 2), media), failed);
    assert.deepEqual(await guest.send(path, 413, "a".repeat(limit - 1), media), failed);
    assert.deepEqual(await guest.send(path, 415, {}, { "Content-Type": "text/plain" }), failed);
  };
  await checkAuthLimit("/api/auth/sign-in/email", 4096);
  await checkAuthLimit("/api/auth/passkey/generate-register-options", 32_768);
  const invalid = await fetch(`${lab.origin}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { Origin: lab.origin, ...media },
    body: Buffer.concat([
      Buffer.from('{"email":"sample@example.test","password":"'),
      Buffer.of(255),
      Buffer.from('"}'),
    ]),
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), failed);
  const a = await account(lab, "session");
  assert.deepEqual(await a.send(root, 400, "a".repeat(524_286), media), {
    error: "InvalidRequest",
  });
  assert.deepEqual(await a.send(root, 413, "a".repeat(524_287), media), {
    error: "RequestTooLarge",
  });
  const previous = a.cookie();
  assert.ok(previous.length > 0);
  await a.send(root, 401, undefined, { Cookie: `${previous}x` });
  await a.send(root, 403, { name: "Test" }, { Origin: "https://other.invalid" });
  const other = await account(lab, "other-session");
  await a.send(root, 412, { name: "Stale" }, { Cookie: other.cookie() });
  await a.send(root, 412, undefined, { Cookie: other.cookie() });
  await a.send(root, 412, { name: "Missing actor" }, { "X-House-Actor": "" });
  assert.deepEqual(await other.send(root, 200), { workspaces: [], shared: [], invitations: [] });
  await a.send(root, 415, { name: "Test" }, { "Content-Type": "text/plain" });
  await a.send(root, 413, { name: "a".repeat(525_000) });
  await a.send(root, 400, { name: "Test", ownerId: "other" });
  await lab.db
    .prepare(
      "CREATE TRIGGER blocked_delete BEFORE DELETE ON session BEGIN SELECT RAISE(FAIL, 'test'); END",
    )
    .run();
  try {
    await a.send("/api/auth/sign-out", 503, {});
    assert.equal(a.cookie(), previous);
  } finally {
    await lab.db.prepare("DROP TRIGGER blocked_delete").run();
  }
  await a.send("/api/auth/sign-out", 200, {});
  await a.send(root, 401, undefined, { Cookie: previous });
  await a.send("/api/auth/sign-in/email", 401, { ...a.credentials, password: randomUUID() });
  await a.send("/api/auth/sign-in/email", 200, a.credentials);
  assert.notEqual(a.cookie(), previous);
  await a.send(root, 200);
  const expired = await lab.db
    .prepare("UPDATE session SET expires_at = 0 WHERE user_id = ?")
    .bind(a.id)
    .run();
  assert.equal(expired.meta.changes, 1);
  await a.send(root, 401);
};

const separation = async function separation(
  lab: Lab,
  a: Client,
  b: Client,
  one: Project,
  two: Project,
) {
  const first = await publish(a, one, singleLight);
  const other = await publish(b, two, squareLight);
  assert.equal(first.number, 1);
  const before = await objectKeys(lab);
  const key = `workspaces/${one.workspace}/designs/${one.design}/revisions/${first.id}.json`;
  assert.equal(before.length, 2);
  assert.ok(before.includes(key));
  const file = await lab.files.get(key);
  assert.ok(file);
  assert.deepEqual(await file.json(), singleLight);
  await b.send(one.practice, 404);
  await b.send(one.drawing, 404);
  await b.send(`${one.revisions}/${first.id}`, 404);
  await b.send(one.revisions, 404, { document: wideLight });
  await b.send(`${one.practice}/addresses`, 404, { name: "Foreign" });
  await b.send(one.designs, 404, { name: "Foreign" });
  await a.send(one.drawing.replace(one.address, two.address), 404);
  await a.send(one.drawing.replace(one.design, two.design), 404);
  await a.send(`${one.revisions}/${other.id}`, 404);
  await a.send(`${one.revisions}/${first.id}?object=${key}`, 400);
  assert.deepEqual(
    await a.send(one.revisions, 400, { document: { ...singleLight, version: 99 } }),
    {
      error: "InvalidDocument",
    },
  );
  assert.deepEqual(await a.send(one.revisions, 400, { document: singleLight, objectKey: key }), {
    error: "InvalidRequest",
  });
  await a.send(one.revisions, 400, { document: { ...singleLight, walls: [] } });
  await b.send(`/api/${key}`, 404);
  const raw = await fetch(`${lab.origin}/${key}`, {
    headers: { Cookie: b.cookie() },
    redirect: "manual",
  });
  assert.equal(raw.status, 404);
  await raw.body?.cancel();
  assert.deepEqual(await objectKeys(lab), before);
  await lab.db
    .prepare(
      "CREATE TRIGGER no_publish BEFORE INSERT ON revision BEGIN SELECT RAISE(FAIL, 'test'); END",
    )
    .run();
  try {
    await a.send(one.revisions, 503, { document: wideLight });
  } finally {
    await lab.db.prepare("DROP TRIGGER no_publish").run();
  }
  assert.deepEqual(await objectKeys(lab), before);
  return first;
};

const independentGrants = async function independentGrants(
  owner: Client,
  member: Client,
  email: string,
  one: Project,
) {
  const accept = async function accept(id: string, designId: string | null) {
    assert.deepEqual(await member.send(`${grant(id)}/accept`, 200, {}), {
      id,
      workspaceId: one.workspace,
      designId,
    });
  };
  const revokeInOrder = async function revokeInOrder(firstGrant: "membership" | "share") {
    const membership = await create(owner, `${one.practice}/invitations`, { email });
    const share = await create(owner, `${one.drawing}/invitations`, { email });
    await accept(membership, null);
    await accept(share, one.design);
    const membershipFirst = firstGrant === "membership";
    const [first, second] = membershipFirst ? [membership, share] : [share, membership];
    await owner.send(`${grant(first)}/revoke`, 200, {});
    assert.equal(
      listing(await member.send(one.drawing, 200)).role,
      membershipFirst ? "commenter" : "member",
    );
    await member.send(one.practice, membershipFirst ? 404 : 200);
    await member.send(one.revisions, membershipFirst ? 403 : 201, { document: singleLight });
    await owner.send(`${grant(second)}/revoke`, 200, {});
    await member.send(one.drawing, 404);
    await member.send(one.revisions, 404, { document: singleLight });
  };
  await revokeInOrder("membership");
  await revokeInOrder("share");
};

const reviewerRead = async function reviewerRead(lab: Lab, reader: Client, one: Project) {
  const rows = await lab.db
    .prepare(
      "SELECT id, number, created_at AS createdAt FROM revision WHERE design_id = ? ORDER BY number DESC",
    )
    .bind(one.design)
    .all<{ id: string; number: number; createdAt: number }>();
  const revisions = rows.results;
  const design = { id: one.design, name: "Front room", role: "commenter" };
  assert.deepEqual(await reader.send(root, 200), {
    workspaces: [],
    shared: [{ ...design, workspaceId: one.workspace, addressId: one.address }],
    invitations: [],
  });
  const visible = await reader.send(one.drawing, 200);
  assert.deepEqual(visible, { ...design, revisions });
  const [newer, initial] = revisions;
  assert.ok(newer && initial);
  assert.deepEqual(await reader.send(`${one.revisions}/${initial.id}`, 200), {
    ...initial,
    document: singleLight,
  });
  assert.deepEqual(await reader.send(`${one.revisions}/${newer.id}`, 200), {
    ...newer,
    document: wideLight,
  });
  return listing(visible);
};

const revokeDuringRead = async function revokeDuringRead(
  lab: Lab,
  userId: string,
  one: Project,
  revisionId: string,
  revoke: () => Promise<unknown>,
) {
  const path = {
    workspaceId: one.workspace,
    addressId: one.address,
    designId: one.design,
    revisionId,
  };
  const db = drizzle(lab.db);
  const files = revisionStorage(await workerFiles(lab));
  const control = await readRevision({ db, userId, storage: files }, path);
  assert.deepEqual(control.document, wideLight);
  let revoked = false;
  const storage = {
    async get(key: Parameters<typeof files.get>[0]) {
      const file = await files.get(key);
      await revoke();
      revoked = true;
      return file;
    },
  };
  await assert.rejects(readRevision({ db, userId, storage }, path), {
    _tag: "WorkspaceError",
    code: "NotFound",
  });
  assert.equal(revoked, true);
};

const participants = async function participants(lab: Lab) {
  const owner = await account(lab, "owner");
  const other = await account(lab, "other");
  const member = await account(lab, "member");
  const reader = await account(lab, "reviewer");
  const one = await project(owner, "North Practice");
  const two = await project(other, "South Practice");
  const initial = await separation(lab, owner, other, one, two);
  const management = `${one.practice}/invitations`;
  const shares = `${one.drawing}/invitations`;
  const staff = await create(owner, management, { email: member.credentials.email });
  await other.send(`${grant(staff)}/accept`, 404, {});
  await other.send(`${grant(staff)}/revoke`, 404, {});
  await member.send(`${grant(staff)}/accept`, 200, {});
  await member.send(`${grant(staff)}/accept`, 404, {});
  await member.send(management, 403, { email: reader.credentials.email });
  await member.send(`${grant(staff)}/revoke`, 404, {});
  await member.send(two.practice, 404);
  const checkSummary = async function checkSummary(user: Client, role: string) {
    const summary = { id: one.workspace, name: "North Practice", role };
    assert.deepEqual(await user.send(root, 200), {
      workspaces: [summary],
      shared: [],
      invitations: [],
    });
    assert.partialDeepStrictEqual(await user.send(one.practice, 200), summary);
  };
  await Promise.all([checkSummary(owner, "owner"), checkSummary(member, "member")]);
  assert.equal(listing(await member.send(one.drawing, 200)).role, "member");
  const sibling = await create(member, one.designs, { name: "Sibling" });
  const invitation = { email: reader.credentials.email.toUpperCase() };
  const pending = await create(member, shares, invitation);
  await owner.send(shares, 409, invitation);
  await owner.send(`${grant(pending)}/revoke`, 200, {});
  await reader.send(`${grant(pending)}/accept`, 404, {});
  const guest = await create(member, shares, invitation);
  await reader.send(one.drawing, 404);
  await reader.send(`${grant(guest)}/accept`, 200, {});
  await reader.send(one.practice, 404);
  assert.deepEqual(await reader.send(root, 200), {
    workspaces: [],
    invitations: [],
    shared: [
      {
        workspaceId: one.workspace,
        addressId: one.address,
        id: one.design,
        name: "Front room",
        role: "commenter",
      },
    ],
  });
  await reader.send(`${one.designs}/${sibling}`, 404);
  await reader.send(one.designs, 404, { name: "Private" });
  await reader.send(one.revisions, 403, { document: wideLight });
  await reader.send(shares, 400, { email: other.credentials.email, role: "owner" });
  await reader.send(`${grant(guest)}/revoke`, 404, {});
  const delegated = await create(reader, shares, { email: other.credentials.email });
  const newer = await publish(member, one, wideLight);
  assert.equal(newer.number, 2);
  const visible = await reviewerRead(lab, reader, one);
  assert.equal(visible.role, "commenter");
  assert.deepEqual(visible.revisions, [newer, initial]);
  await owner.send(`${grant(delegated)}/revoke`, 200, {});
  const notifications = async () => {
    const rows = await lab.db
      .prepare(
        `SELECT n.revision_id, n.recipient_id FROM revision_notification n
       JOIN revision r ON r.id = n.revision_id WHERE r.design_id = ? OR n.recipient_id = ?
       ORDER BY n.revision_id, n.recipient_id`,
      )
      .bind(one.design, reader.id)
      .all();
    return rows.results;
  };
  const expected = [{ revision_id: newer.id, recipient_id: reader.id }];
  assert.deepEqual(await notifications(), expected);
  await revokeDuringRead(
    lab,
    reader.id,
    one,
    newer.id,
    async () => await owner.send(`${grant(guest)}/revoke`, 200, {}),
  );
  await reader.send(one.drawing, 404);
  await reader.send(`${one.revisions}/${newer.id}`, 404);
  await reader.send(shares, 404, { email: other.credentials.email });
  await owner.send(`${grant(staff)}/revoke`, 200, {});
  await member.send(one.practice, 404);
  await member.send(one.revisions, 404, { document: squareLight });
  const [a, b] = await Promise.all([
    publish(owner, one, squareLight),
    publish(owner, one, wideLight),
  ]);
  assert.deepEqual(
    [a.number, b.number].toSorted((x, y) => x - y),
    [3, 4],
  );
  assert.deepEqual(await notifications(), expected);
  const stored = await objectKeys(lab);
  assert.equal(stored.length, 5);
  await independentGrants(owner, member, member.credentials.email, one);
};

await test("actual Worker, Better Auth, D1 and R2 enforce identity and design scope", async (t) => {
  const lab = await localWorker(5290);
  t.after(async () => {
    await lab.worker.dispose();
  });
  await t.test("production health reports only validated stage and revision metadata", async () => {
    await deploymentMetadata(lab);
  });
  await t.test("readiness checks metadata, D1 and R2 before sign-in", async () => {
    await readiness(lab);
  });
  await t.test(
    "invalid sessions, origin checks, failed revocation, sign-out, replay and expiry",
    async () => {
      await sessionLifecycle(lab);
    },
  );
  await t.test(
    "two practices, membership, invitations, scoped files, revisions, rollback and revocation",
    async () => {
      await participants(lab);
    },
  );
  await t.test(
    "MCP design reads check the issued ten-minute grant and session through the final storage read",
    async () => {
      await mcpChecks(lab);
    },
  );
  await t.test(
    "MCP access follows accepted invitation, revocation, sign-out, session expiry and verification",
    async () => {
      await accessPaths(lab);
    },
  );
});

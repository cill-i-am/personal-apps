import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import * as S from "effect/Schema";

import type { WorkerBindings } from "../server/worker";
import type { localWorker } from "../scripts/runtime.mts";

export type Lab = Awaited<ReturnType<typeof localWorker>>;
const uuid = S.String.check(S.isUUID(4));
const identified = S.decodeUnknownSync(S.Struct({ id: uuid }));
const reference = S.decodeUnknownSync(S.Struct({ id: uuid, number: S.Int }));
export const listing = S.decodeUnknownSync(
  S.Struct({ role: S.String, revisions: S.Array(S.Struct({ id: uuid, number: S.Int })) }),
);
const userFields = S.Struct({
  id: S.String,
  email: S.String,
  emailVerified: S.Boolean,
  name: S.String,
});
const strict = { onExcessProperty: "error" } as const;
const credentialsResult = S.decodeUnknownOption(S.Struct({ user: userFields }), strict);
const sessionResult = S.decodeUnknownOption(
  S.Struct({ user: userFields, session: S.Struct({ expiresAt: S.NonEmptyString }) }),
  strict,
);

const login = function login(input: unknown, session = false) {
  const result = session ? sessionResult(input) : credentialsResult(input);
  assert.ok(result._tag === "Some", "Unexpected public authentication fields");
  return result.value;
};

export const client = function client(lab: Lab) {
  let cookie = "";
  let actor = "";
  const send = async function send(
    path: string,
    expected: number,
    body?: unknown,
    extra: Record<string, string> = {},
  ) {
    const headers = new Headers({
      "Content-Type": "application/json",
      Origin: lab.origin,
      Cookie: cookie,
      ...(actor && { "X-House-Actor": actor }),
      ...extra,
    });
    const res = await fetch(lab.origin + path, {
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers,
      redirect: "manual",
    });
    assert.equal(
      res.status,
      expected,
      `${path.split("/").at(-1)} expected ${expected}, got ${res.status}`,
    );
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const set = res.headers.getSetCookie().find((s) => s.includes("session_token="));
    if (set !== undefined) {
      assert.match(set, /HttpOnly/iu);
      const [sessionCookie] = set.split(";");
      assert.ok(sessionCookie !== undefined && sessionCookie !== null && sessionCookie !== "");
      cookie = sessionCookie;
    }
    const raw = await res.text();
    assert.ok(
      !/"(?:token|password|accessToken|refreshToken)"\s*:/iu.test(raw),
      "Credential in response",
    );
    const decoded: unknown = JSON.parse(raw);
    if (res.ok && (path === "/api/auth/sign-up/email" || path === "/api/auth/sign-in/email")) {
      actor = login(decoded).user.id;
    }
    return decoded;
  };
  return { send, cookie: () => cookie };
};
export type Client = ReturnType<typeof client>;

export const account = async function account(lab: Lab, name: string) {
  const agent = client(lab);
  const credentials = { email: `${name}@example.test`, password: randomUUID() };
  const response = await agent.send("/api/auth/sign-up/email", 200, { name, ...credentials });
  const subject = login(response).user;
  assert.equal(subject.emailVerified, false);
  await agent.send("/api/workspaces", 403);
  await lab.db
    .prepare("UPDATE user SET email_verified = 1 WHERE id = ? AND email = ?")
    .bind(subject.id, credentials.email)
    .run();
  const active = await agent.send("/api/auth/get-session", 200);
  assert.deepEqual(login(active, true).user, { ...subject, emailVerified: true });
  return { ...agent, credentials, id: subject.id };
};
export const root = "/api/workspaces";
export const grant = (id: string) => `/api/invitations/${id}`;
export const create = async function create(c: Client, path: string, data: unknown) {
  return identified(await c.send(path, 201, data)).id;
};
export const project = async function project(c: Client, label: string) {
  const workspace = await create(c, root, { name: label });
  const practice = `${root}/${workspace}`;
  const address = await create(c, `${practice}/addresses`, { name: "Example Street" });
  const designs = `${practice}/addresses/${address}/designs`;
  const design = await create(c, designs, { name: "Front room" });
  const drawing = `${designs}/${design}`;
  return {
    workspace,
    practice,
    address,
    designs,
    design,
    drawing,
    revisions: `${drawing}/revisions`,
  };
};
export type Project = Awaited<ReturnType<typeof project>>;
export const publish = async function publish(c: Client, p: Project, document: unknown) {
  return reference(await c.send(p.revisions, 201, { document }));
};
export const workerFiles = async function workerFiles(lab: Lab) {
  const { FILES } = await lab.worker.getBindings<Pick<WorkerBindings, "FILES">>();
  return FILES;
};

export const objectKeys = async function objectKeys(lab: Lab) {
  const files = await lab.files.list();
  return files.objects.map((o) => o.key).toSorted();
};

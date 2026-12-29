import type { D1Database } from "@cloudflare/workers-types";
import { and, desc, eq, exists, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import * as Data from "effect/Data";
import * as Schema from "effect/Schema";
import { Hono } from "hono";

import type { Scene } from "../src/scene";
import type { Identity } from "./auth";
import { user } from "./auth-schema";
import {
  address,
  design,
  designAccess,
  invitation,
  revision,
  revisionNotification,
  workspace,
  workspaceAccess,
} from "./workspace-schema";

type RevisionPath = readonly [workspace: string, design: string, revision: string];

export interface RevisionStorage {
  readonly put: (path: RevisionPath, data: unknown) => Promise<void>;
  readonly get: (path: RevisionPath) => Promise<Scene>;
  readonly remove: (path: RevisionPath) => Promise<void>;
}

interface Bindings {
  readonly db: DrizzleD1Database;
  readonly userId: string;
  readonly email: string;
  readonly storage: RevisionStorage;
}

const errors = {
  InvalidRequest: 400,
  VerificationRequired: 403,
  Forbidden: 403,
  NotFound: 404,
  AlreadyInvited: 409,
} as const;

class WorkspaceError extends Data.TaggedError("WorkspaceError")<{
  readonly code: keyof typeof errors;
}> {}

const json = function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
};

const required = function required<A>(value: A | undefined) {
  if (value === undefined) {
    throw new WorkspaceError({ code: "NotFound" });
  }
  return value;
};

const isId = Schema.is(Schema.String.check(Schema.isUUID(4)));
const parseId = function parseId(value: string) {
  if (!isId(value)) {
    throw new WorkspaceError({ code: "NotFound" });
  }
  return value;
};

const named = Schema.Struct({
  name: Schema.Trim.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(120),
    Schema.isPattern(/^[^\p{Cc}]+$/u),
  ),
});
const invite = Schema.Struct({
  email: Schema.Trim.check(
    Schema.isMaxLength(254),
    Schema.isPattern(/^[a-z0-9_%+'-]+(?:\.[a-z0-9_%+'-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu),
  ),
});
const publication = Schema.Struct({ document: Schema.Record(Schema.String, Schema.Unknown) });
const empty = Schema.Record(Schema.String, Schema.Never);

const parseBody = async function parseBody<S extends Schema.ConstraintDecoder<unknown>>(
  request: Request,
  schema: S,
) {
  const input: unknown = await request.json().catch(() => null);
  const result = Schema.decodeUnknownOption(schema, { onExcessProperty: "error" })(input);
  if (result._tag === "None") {
    throw new WorkspaceError({ code: "InvalidRequest" });
  }
  return result.value;
};

const practice = function practice(userId: string, workspaceId: string) {
  return and(
    eq(workspaceAccess.userId, userId),
    eq(workspaceAccess.workspaceId, parseId(workspaceId)),
  );
};

interface DesignRoute {
  readonly workspaceId: string;
  readonly addressId: string;
  readonly designId: string;
}

export const scopedDesign = function scopedDesign(userId: string, path: DesignRoute) {
  return and(
    eq(designAccess.userId, userId),
    eq(designAccess.workspaceId, parseId(path.workspaceId)),
    eq(designAccess.addressId, parseId(path.addressId)),
    eq(designAccess.designId, parseId(path.designId)),
  );
};

const verified = function verified(id: string, email: string) {
  return and(
    eq(user.id, id),
    eq(user.emailVerified, true),
    eq(sql`lower(trim(${user.email}))`, email),
  );
};

const app = new Hono<{ Bindings: Bindings }>();
const root = "/api/workspaces";
const practicePath = `${root}/:workspaceId` as const;
const designsPath = `${practicePath}/addresses/:addressId/designs` as const;
const designPath = `${designsPath}/:designId` as const;
const invitationRole = sql<
  "member" | "commenter"
>`case when ${invitation.designId} is null then 'member' else 'commenter' end`;

const invitationStatus = sql<
  "pending" | "accepted"
>`case when ${invitation.acceptedBy} is null then 'pending' else 'accepted' end`;

app.notFound(() => json({ error: "NotFound" }, 404));
app.onError((problem) => {
  if (problem instanceof WorkspaceError) {
    return json({ error: problem.code }, errors[problem.code]);
  }
  throw problem;
});

const workspaceFields = {
  id: workspaceAccess.workspaceId,
  name: workspaceAccess.name,
  role: workspaceAccess.role,
};
app.get(root, async ({ env: { db, userId, email } }) => {
  const [workspaces, shared, invitations] = await db.batch([
    db.select(workspaceFields).from(workspaceAccess).where(eq(workspaceAccess.userId, userId)),
    db
      .select({
        workspaceId: designAccess.workspaceId,
        addressId: designAccess.addressId,
        id: designAccess.designId,
        name: designAccess.name,
        role: designAccess.role,
      })
      .from(designAccess)
      .where(and(eq(designAccess.userId, userId), eq(designAccess.role, "commenter"))),
    db
      .select({
        id: invitation.id,
        role: invitationRole,
        name: sql<string>`coalesce(${design.name}, ${workspace.name})`,
      })
      .from(invitation)
      .innerJoin(workspace, eq(workspace.id, invitation.workspaceId))
      .leftJoin(design, eq(design.id, invitation.designId))
      .where(and(eq(invitation.email, email), isNull(invitation.acceptedBy))),
  ]);
  return json({ workspaces, shared, invitations });
});

app.post(root, async ({ req, env: { db, userId } }) => {
  const { name } = await parseBody(req.raw, named);
  const id = crypto.randomUUID();
  await db.insert(workspace).values({ id, ownerId: userId, name });
  return json({ id, name }, 201);
});

app.get(practicePath, async ({ req, env: { db, userId } }) => {
  const workspaceId = req.param("workspaceId");
  const access = practice(userId, workspaceId);
  const [practices, addresses, designs, invitations] = await db.batch([
    db.select(workspaceFields).from(workspaceAccess).where(access),
    db
      .select({ id: address.id, name: address.name })
      .from(address)
      .innerJoin(workspaceAccess, eq(workspaceAccess.workspaceId, address.workspaceId))
      .where(access),
    db
      .select({ id: design.id, addressId: design.addressId, name: design.name })
      .from(design)
      .innerJoin(workspaceAccess, eq(workspaceAccess.workspaceId, design.workspaceId))
      .where(access),
    db
      .select({
        id: invitation.id,
        email: invitation.email,
        role: invitationRole,
        status: invitationStatus,
        designId: invitation.designId,
      })
      .from(invitation)
      .innerJoin(workspaceAccess, eq(workspaceAccess.workspaceId, invitation.workspaceId))
      .where(and(access, or(eq(workspaceAccess.role, "owner"), isNotNull(invitation.designId)))),
  ]);
  return json({ ...required(practices[0]), addresses, designs, invitations });
});

app.post(`${practicePath}/addresses`, async ({ req, env: { db, userId } }) => {
  const { name } = await parseBody(req.raw, named);
  const [created] = await db
    .insert(address)
    .select(
      db
        .select({
          id: sql`${crypto.randomUUID()}`.as("id"),
          workspaceId: workspaceAccess.workspaceId,
          name: sql`${name}`.as("name"),
        })
        .from(workspaceAccess)
        .where(practice(userId, req.param("workspaceId"))),
    )
    .returning({ id: address.id, name: address.name });
  return json(required(created), 201);
});

app.post(designsPath, async ({ req, env: { db, userId } }) => {
  const { name } = await parseBody(req.raw, named);
  const { workspaceId, addressId } = req.param();
  const [created] = await db
    .insert(design)
    .select(
      db
        .select({
          id: sql`${crypto.randomUUID()}`.as("id"),
          workspaceId: address.workspaceId,
          addressId: address.id,
          name: sql`${name}`.as("name"),
        })
        .from(address)
        .innerJoin(workspaceAccess, eq(workspaceAccess.workspaceId, address.workspaceId))
        .where(and(practice(userId, workspaceId), eq(address.id, parseId(addressId)))),
    )
    .returning({ id: design.id, name: design.name });
  return json(required(created), 201);
});

const revisionFields = { id: revision.id, number: revision.number, createdAt: revision.createdAt };
const designFields = {
  id: designAccess.designId,
  name: designAccess.name,
  role: designAccess.role,
};

export const designRevisions = function designRevisions(
  db: DrizzleD1Database,
  userId: string,
  path: DesignRoute,
  before?: number,
) {
  return db
    .select(revisionFields)
    .from(revision)
    .innerJoin(designAccess, eq(designAccess.designId, revision.designId))
    .where(
      and(
        scopedDesign(userId, path),
        before === undefined ? undefined : lt(revision.number, before),
      ),
    )
    .orderBy(desc(revision.number));
};

app.get(designPath, async ({ req, env: { db, userId } }) => {
  const access = scopedDesign(userId, req.param());
  const [visible, revisions] = await db.batch([
    db.select(designFields).from(designAccess).where(access),
    designRevisions(db, userId, req.param()),
  ]);
  return json({ ...required(visible[0]), revisions });
});

export const readRevision = async function readRevision(
  {
    db,
    userId,
    storage,
  }: Pick<Bindings, "db" | "userId"> & { storage: Pick<RevisionStorage, "get"> },
  path: DesignRoute & { readonly revisionId: string },
) {
  const visible = db
    .select(revisionFields)
    .from(revision)
    .innerJoin(designAccess, eq(designAccess.designId, revision.designId))
    .where(and(scopedDesign(userId, path), eq(revision.id, parseId(path.revisionId))));
  const metadata = required(await visible.get());
  const document = await storage.get([path.workspaceId, path.designId, metadata.id]);

  required(await visible.get());
  return { ...metadata, document };
};

app.get(`${designPath}/revisions/:revisionId`, async ({ req, env }) =>
  json(await readRevision(env, req.param())),
);

app.post(`${designPath}/revisions`, async ({ req, env: { db, userId, storage } }) => {
  const path = req.param();
  const access = scopedDesign(userId, path);
  const current = required(await db.select(designFields).from(designAccess).where(access).get());
  if (current.role !== "owner" && current.role !== "member") {
    throw new WorkspaceError({ code: "Forbidden" });
  }
  const { document } = await parseBody(req.raw, publication);
  const id = crypto.randomUUID();
  const key: RevisionPath = [path.workspaceId, path.designId, id];
  await storage.put(key, document);

  const [published] = await db
    .batch([
      db
        .insert(revision)
        .select(
          db
            .select({
              id: sql`${id}`.as("id"),
              designId: designAccess.designId,
              number:
                sql`(select coalesce(max(number), 0) + 1 from revision where design_id = ${path.designId})`.as(
                  "number",
                ),
              createdAt: sql`${Date.now()}`.as("createdAt"),
              publisherId: designAccess.userId,
            })
            .from(designAccess)
            .where(and(access, inArray(designAccess.role, ["owner", "member"]))),
        )
        .returning(revisionFields),
      db.insert(revisionNotification).select(
        db
          .select({ revisionId: revision.id, recipientId: user.id })
          .from(revision)
          .innerJoin(invitation, eq(invitation.designId, revision.designId))
          .innerJoin(user, eq(user.id, invitation.acceptedBy))
          .where(and(eq(revision.id, id), ne(user.id, userId), eq(user.emailVerified, true))),
      ),
    ])
    .catch(async (error: unknown) => {
      const committed = await db
        .select({ id: revision.id })
        .from(revision)
        .where(eq(revision.id, id))
        .get();
      if (!committed) {
        await storage.remove(key);
      }
      throw error;
    });
  if (!published[0]) {
    await storage.remove(key);
  }
  return json(required(published[0]), 201);
});

const inviteByEmail = async function inviteByEmail(
  { db, email, userId }: Bindings,
  request: Request,
  path: { workspaceId: string } | DesignRoute,
) {
  const details = await parseBody(request, invite);
  const recipient = details.email.toLowerCase();
  if (recipient === email) {
    throw new WorkspaceError({ code: "InvalidRequest" });
  }
  const id = crypto.randomUUID();
  const designId = "designId" in path ? path.designId : null;
  const allowed =
    "designId" in path
      ? db.select({ id: designAccess.userId }).from(designAccess).where(scopedDesign(userId, path))
      : db
          .select({ id: workspaceAccess.userId })
          .from(workspaceAccess)
          .where(and(practice(userId, path.workspaceId), eq(workspaceAccess.role, "owner")));
  const [created] = await db
    .insert(invitation)
    .select(
      db
        .select({
          id: sql`${id}`.as("id"),
          workspaceId: sql`${path.workspaceId}`.as("workspaceId"),
          designId: sql`${designId}`.as("designId"),
          email: sql`${recipient}`.as("email"),
          invitedBy: user.id,
          acceptedBy: sql`null`.as("acceptedBy"),
        })
        .from(user)
        .where(and(eq(user.id, userId), exists(allowed))),
    )
    .onConflictDoNothing()
    .returning({ id: invitation.id });
  if (created) {
    return json(created, 201);
  }
  if (await allowed.get()) {
    throw new WorkspaceError({ code: "AlreadyInvited" });
  }
  if (
    !(designId !== undefined && designId !== null && designId !== "") &&
    (await db.select().from(workspaceAccess).where(practice(userId, path.workspaceId)).get())
  ) {
    throw new WorkspaceError({ code: "Forbidden" });
  }
  throw new WorkspaceError({ code: "NotFound" });
};

app.post(
  `${practicePath}/invitations`,
  async ({ req, env }) => await inviteByEmail(env, req.raw, req.param()),
);
app.post(
  `${designPath}/invitations`,
  async ({ req, env }) => await inviteByEmail(env, req.raw, req.param()),
);

app.post("/api/invitations/:id/accept", async ({ req, env: { db, userId, email } }) => {
  await parseBody(req.raw, empty);
  const [accepted] = await db
    .update(invitation)
    .set({ acceptedBy: userId })
    .where(
      and(
        eq(invitation.id, parseId(req.param("id"))),
        eq(invitation.email, email),
        isNull(invitation.acceptedBy),
        exists(db.select({ id: user.id }).from(user).where(verified(userId, email))),
      ),
    )
    .returning({
      id: invitation.id,
      workspaceId: invitation.workspaceId,
      designId: invitation.designId,
    });
  return json(required(accepted));
});

app.post("/api/invitations/:id/revoke", async ({ req, env: { db, userId } }) => {
  await parseBody(req.raw, empty);
  const permitted = db
    .select({ workspaceId: workspaceAccess.workspaceId })
    .from(workspaceAccess)
    .where(
      and(
        eq(workspaceAccess.userId, userId),
        or(eq(workspaceAccess.role, "owner"), isNotNull(invitation.designId)),
      ),
    );
  const [revoked] = await db
    .delete(invitation)
    .where(
      and(eq(invitation.id, parseId(req.param("id"))), inArray(invitation.workspaceId, permitted)),
    )
    .returning({ id: invitation.id, designId: invitation.designId, status: invitationStatus });
  return json(required(revoked));
});

export const handleWorkspace: (
  request: Request,
  db: D1Database,
  identity: Pick<Identity, "id" | "email" | "emailVerified">,
  storage: RevisionStorage,
) => Promise<Response> = async function handleWorkspace(request, db, identity, storage) {
  const database = drizzle(db);
  const email = identity.email.trim().toLowerCase();
  if (
    !identity.emailVerified ||
    !(await database.select({ id: user.id }).from(user).where(verified(identity.id, email)).get())
  ) {
    return json({ error: "VerificationRequired" }, 403);
  }
  if (new URL(request.url).search) {
    return json({ error: "InvalidRequest" }, 400);
  }
  if (request.method !== "GET" && request.method !== "POST") {
    return json({ error: "NotFound" }, 404);
  }
  return await app.fetch(request, { db: database, userId: identity.id, email, storage });
};

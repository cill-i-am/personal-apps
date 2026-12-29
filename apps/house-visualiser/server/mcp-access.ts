import { symmetricDecodeJWT, symmetricEncodeJWT } from "better-auth/crypto";
import { and, eq, gt } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as S from "effect/Schema";

import type { AuthBindings, Identity } from "./auth";
import { session } from "./auth-schema";
import { scopedDesign } from "./tenancy";
import { designAccess } from "./workspace-schema";

export const endpoint = "/api/mcp";
export const grantPath = "/api/mcp/access";
const salt = "house-visualiser/mcp/design-read/v1";
const lifetime = 600;
const uuid = S.String.check(S.isUUID(4));
const selection = S.Struct({
  scope: S.Literal("design:read"),
  workspaceId: uuid,
  addressId: uuid,
  designId: uuid,
});
const claim = S.Struct({
  ...selection.fields,
  sid: S.NonEmptyString,
  sub: S.NonEmptyString,
  aud: S.NonEmptyString,
  exp: S.Int,
});
export type DesignGrant = typeof claim.Type;
const decode = S.decodeUnknownOption(selection, { onExcessProperty: "error" });

export const active = async function active(
  env: Pick<AuthBindings, "DB" | "APP_ORIGIN">,
  grant: DesignGrant,
) {
  if (grant.aud !== env.APP_ORIGIN + endpoint || grant.exp * 1000 <= Date.now()) {
    return false;
  }
  const row = await drizzle(env.DB)
    .select({ id: designAccess.designId })
    .from(designAccess)
    .innerJoin(session, eq(session.userId, designAccess.userId))
    .where(
      and(
        scopedDesign(grant.sub, grant),
        eq(session.id, grant.sid),
        gt(session.expiresAt, new Date()),
      ),
    )
    .get();
  return row !== undefined;
};

export const issueGrant = async function issueGrant(
  request: Request,
  env: AuthBindings,
  identity: Identity & { readonly sessionId: string },
) {
  const input: unknown = await request.json().catch(() => null);
  const scope = decode(input);
  if (scope._tag === "None") {
    return Response.json({ error: "InvalidRequest" }, { status: 400 });
  }
  const payload = {
    ...scope.value,
    sid: identity.sessionId,
    sub: identity.id,
    aud: env.APP_ORIGIN + endpoint,
  };
  if (
    !identity.emailVerified ||
    !(await active(env, { ...payload, exp: Math.floor(Date.now() / 1000) + lifetime }))
  ) {
    return Response.json({ error: "NotFound" }, { status: 404 });
  }
  return Response.json({
    access_token: await symmetricEncodeJWT(payload, env.BETTER_AUTH_SECRET, salt, lifetime),
    token_type: "Bearer",
    expires_in: lifetime,
    scope: payload.scope,
  });
};

export const authenticateMcp = async function authenticateMcp(request: Request, env: AuthBindings) {
  const header = request.headers.get("authorization");
  if (
    header === null ||
    header.length > 2048 ||
    !/^Bearer [\w.-]+$/iu.test(header) ||
    request.headers.has("cookie")
  ) {
    return null;
  }
  const data = await symmetricDecodeJWT<unknown>(header.slice(7), env.BETTER_AUTH_SECRET, salt);
  if (S.is(claim)(data) && (await active(env, data))) {
    return data;
  }
  return null;
};

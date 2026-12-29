import { passkey } from "@better-auth/passkey";
import type { D1Database } from "@cloudflare/workers-types";
import { APIError } from "better-auth/api";
import { Schema as S } from "effect";

import { enrollmentSubject, finishEnrollment, registrationContext } from "./enrollment";

type Active = {
  user: { id: string; emailVerified: boolean };
  session: { createdAt: Date };
} | null;

const isFresh = function isFresh(active: Active) {
  return (
    active?.user.emailVerified === true &&
    Date.now() - active.session.createdAt.getTime() < 5 * 60_000
  );
};

export const housePasskeys = function housePasskeys(db: D1Database, url: URL, local: boolean) {
  return passkey({
    rpID: url.hostname,
    rpName: "House Visualiser",
    origin: url.origin,
    advanced: { webAuthnChallengeCookie: "passkey_challenge" },
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    registration: {
      requireSession: false,
      async resolveUser({ context }) {
        if (!(context !== undefined && context !== null && context !== "")) {
          throw new APIError("UNAUTHORIZED");
        }
        return await enrollmentSubject(db, context, local);
      },
      async afterVerification({ context, ctx, user }) {
        const active = ctx.context.session;
        if (context !== undefined && context !== null && context !== "") {
          if (active) {
            throw new APIError("FORBIDDEN");
          }
          await finishEnrollment(db, context, user, local);
        } else if (!active || active.user.id !== user.id || !isFresh(active)) {
          throw new APIError("FORBIDDEN");
        }
      },
    },
    authentication: {
      async afterVerification({ clientData }) {
        const verified = await db
          .prepare(`SELECT 1 FROM passkey p JOIN user u ON u.id = p.user_id
          WHERE p.credential_id = ? AND u.email_verified = 1`)
          .bind(clientData.id)
          .first();
        if (!verified) {
          throw new APIError("FORBIDDEN");
        }
      },
    },
  });
};

const prefix = "/api/auth/passkey/";
const beginAdd = `${prefix}generate-register-options`;
const beginLogin = `${prefix}generate-authenticate-options`;
const finishAdd = `${prefix}verify-registration`;
const finishLogin = `${prefix}verify-authentication`;
const empty = S.is(S.Record(S.String, S.Never));
const credential = S.Struct({
  response: S.Record(S.String, S.Unknown),
});

export const isPasskeyPath = function isPasskeyPath(path: string) {
  return path === beginAdd || path === beginLogin || path === finishAdd || path === finishLogin;
};

interface Ceremony {
  request: Request;
  input: unknown;
  active: Active;
  local: boolean;
}

export const ceremonyRequest: (input0: Ceremony) => Promise<Request | number> =
  async function ceremonyRequest({ request, input, active, local }) {
    const url = new URL(request.url);
    const path = url.pathname;
    const signingIn = path === beginLogin || path === finishLogin;
    if (active && (signingIn || !isFresh(active))) {
      return 403;
    }
    const headers = new Headers(request.headers);
    headers.delete("Content-Length");
    if (path === beginLogin || path === beginAdd) {
      if (path === beginAdd && !active) {
        const context = await registrationContext(input, local);
        if (!(context !== undefined && context !== null && context !== "")) {
          return empty(input) ? 401 : 400;
        }
        url.searchParams.set("context", context);
      } else if (!empty(input)) {
        return 400;
      }
      headers.delete("Content-Type");
      return new Request(url, { method: "GET", headers });
    }
    const parsed = S.decodeUnknownOption(credential, { onExcessProperty: "error" })(input);
    if (parsed._tag === "None") {
      return 400;
    }
    return new Request(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        response: parsed.value.response,
        ...(path === finishAdd && !active && { createSession: true }),
      }),
    });
  };

export const challengeResponse = function challengeResponse(
  path: string,
  response: Response,
  headers: Headers,
) {
  if (path === beginLogin || path === beginAdd) {
    headers.set("Content-Type", "application/json");
    return new Response(response.body, { headers });
  }
  return Response.json({ success: true }, { headers });
};

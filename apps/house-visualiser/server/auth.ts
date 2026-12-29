import type { D1Database } from "@cloudflare/workers-types";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { betterAuth } from "better-auth/minimal";
import { drizzle } from "drizzle-orm/d1";

import * as schema from "./auth-schema";
import { ceremonyRequest, challengeResponse, housePasskeys, isPasskeyPath } from "./passkeys";
import { readBody } from "./request";

export interface AuthBindings {
  readonly APP_ORIGIN: string;
  readonly HOUSE_STAGE: string;
  readonly BETTER_AUTH_SECRET: string;
  readonly DB: D1Database;
}

export interface Identity {
  readonly id: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly name: string;
}

const signup = "/api/auth/sign-up/email";
const signin = "/api/auth/sign-in/email";
const signout = "/api/auth/sign-out";
const session = "/api/auth/get-session";
const maxBytes = 4096;

const failure = function failure(status: number) {
  return Response.json(
    { error: "AuthRequestFailed" },
    {
      status,
      headers: { "Cache-Control": "no-store" },
    },
  );
};

const sameOrigin = function sameOrigin(request: Request, origin: string) {
  const from = request.headers.get("Origin");
  return (
    new URL(request.url).origin === origin &&
    (from === origin || (from === null && request.method === "GET"))
  );
};

const isRecord = function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
};

const validFields = function validFields(path: string, value: unknown) {
  if (!isRecord(value)) {
    return false;
  }
  const size = Object.keys(value).length;
  if (path === signout) {
    return size === 0;
  }
  if (typeof value.email !== "string" || typeof value.password !== "string") {
    return false;
  }
  if (path === signin) {
    return size === 2;
  }
  return (
    size === 3 &&
    value.email.toLowerCase().endsWith("@example.test") &&
    typeof value.name === "string" &&
    value.name.trim().length > 0
  );
};

const parsePost = async function parsePost(request: Request, limit: number) {
  const bytes = await readBody(request, limit);
  if (typeof bytes === "number") {
    return failure(bytes);
  }
  try {
    const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return { input };
  } catch {
    return failure(400);
  }
};

const identity: (input: unknown) => Identity | null = function identity(input) {
  if (!isRecord(input)) {
    return null;
  }
  const { id, email, emailVerified, name } = input;
  if (
    typeof id !== "string" ||
    typeof email !== "string" ||
    typeof emailVerified !== "boolean" ||
    typeof name !== "string"
  ) {
    return null;
  }
  return { id, email, emailVerified, name };
};

const publicResponse = async function publicResponse(path: string, response: Response) {
  if (!response.ok) {
    return failure(response.status >= 400 ? response.status : 500);
  }
  const headers = new Headers({ "Cache-Control": "no-store" });
  for (const cookie of response.headers.getSetCookie()) {
    headers.append("Set-Cookie", cookie);
  }
  if (isPasskeyPath(path)) {
    return challengeResponse(path, response, headers);
  }
  if (path === signout) {
    return Response.json({ success: true }, { headers });
  }
  const data: unknown = await response.json();
  if (path === session && data === null) {
    return Response.json(null, { headers });
  }
  if (!isRecord(data)) {
    return failure(500);
  }
  const user = identity(data.user);
  if (!user) {
    return failure(500);
  }
  if (path !== session) {
    return Response.json({ user }, { headers });
  }
  if (!isRecord(data.session) || typeof data.session.expiresAt !== "string") {
    return failure(500);
  }
  return Response.json({ user, session: { expiresAt: data.session.expiresAt } }, { headers });
};

export const createAuth = function createAuth({
  APP_ORIGIN,
  BETTER_AUTH_SECRET,
  DB,
  HOUSE_STAGE,
}: AuthBindings) {
  const url = URL.canParse(APP_ORIGIN) ? new URL(APP_ORIGIN) : null;
  if (!url || url.origin !== APP_ORIGIN || url.hostname.includes("*")) {
    throw new Error("APP_ORIGIN must be one canonical origin");
  }
  const local = HOUSE_STAGE === "local" && url.hostname === "localhost";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new Error("APP_ORIGIN requires HTTPS outside loopback");
  }
  if (typeof BETTER_AUTH_SECRET !== "string" || BETTER_AUTH_SECRET.trim().length < 32) {
    throw new Error("A Better Auth secret of at least 32 characters is required");
  }

  const auth = betterAuth({
    baseURL: APP_ORIGIN,
    trustedOrigins: [APP_ORIGIN],
    plugins: [housePasskeys(DB, url, local)],
    secret: BETTER_AUTH_SECRET,
    database: drizzleAdapter(drizzle(DB), { provider: "sqlite", schema }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: !local,
      requireEmailVerification: !local,
    },
    session: { disableSessionRefresh: true, cookieCache: { enabled: false } },
    advanced: {
      cookiePrefix: "house-visualiser",
      useSecureCookies: url.protocol === "https:",
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    rateLimit: { enabled: !local, storage: "database" },
    logger: { disabled: true },
    telemetry: { enabled: false },
  });

  const passkeyResponse = async function passkeyResponse(request: Request, path: string) {
    const parsed = await parsePost(request, 32_768);
    if (parsed instanceof Response) {
      return parsed;
    }
    const active = await auth.api.getSession({ headers: request.headers });
    const call = await ceremonyRequest({ request, input: parsed.input, active, local });
    return typeof call === "number"
      ? failure(call)
      : await publicResponse(path, await auth.handler(call));
  };

  return {
    async handle(request: Request) {
      if (!sameOrigin(request, APP_ORIGIN)) {
        return failure(403);
      }
      const { pathname, search } = new URL(request.url);
      if (search) {
        return failure(400);
      }
      if (pathname === session && request.method === "GET") {
        return await publicResponse(pathname, await auth.handler(request));
      }
      if (request.method === "POST" && isPasskeyPath(pathname)) {
        return await passkeyResponse(request, pathname);
      }
      if (
        request.method !== "POST" ||
        !(pathname === signout || pathname === signin || (local && pathname === signup))
      ) {
        return failure(404);
      }
      const parsed = await parsePost(request, maxBytes);
      if (parsed instanceof Response) {
        return parsed;
      }
      if (!validFields(pathname, parsed.input)) {
        return failure(400);
      }
      const response = await auth.handler(
        new Request(request.url, {
          method: "POST",
          headers: request.headers,
          body: JSON.stringify(parsed.input),
        }),
      );

      if (pathname === signout && response.ok) {
        try {
          if (await auth.api.getSession({ headers: request.headers })) {
            return failure(503);
          }
        } catch {
          return failure(503);
        }
      }
      return await publicResponse(pathname, response);
    },

    async getIdentity(request: Request) {
      if (!sameOrigin(request, APP_ORIGIN)) {
        return null;
      }
      const current = await auth.api.getSession({ headers: request.headers });
      const subject = identity(current?.user);
      return current && subject ? { ...subject, sessionId: current.session.id } : null;
    },
  };
};

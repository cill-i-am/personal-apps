import { capturePreview } from "@personal-apps/outcomes/eu";
import { markFailure, instrument } from "@personal-apps/outcomes/http";
import { web } from "./web.ts";
import { scheduledDemo } from "./sandbox.ts";
import { z } from "zod";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import {
  registerAppTool,
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { identity, page } from "./identity.ts";
import { Store, present } from "./store.ts";
import type { Env } from "./store.ts";
import { html } from "./dist/resource.ts";

const uri = "ui://parcels/tracker.html";
const fail = (owner: Request | undefined, text: string) => {
  if (owner) {
    markFailure(owner);
  }
  return {
    isError: true,
    content: [{ type: "text" as const, text }],
  };
};
const serve = async (
  owner: Request | undefined,
  request: Request,
  env: Env,
  tenant: string,
  write: boolean,
) => {
  const store = new Store(env, tenant);
  return await createMcpHandler(
    () => {
      const server = new McpServer({
        name: "parcel-tracker",
        version: "1.0.0",
      });
      const board = async () => {
        const loadResult = await store.load();
        const data = present(loadResult.book);
        return {
          structuredContent: { ...data, canReview: write },
          content: [
            {
              type: "text" as const,
              text: [
                ...data.parcels.map((p) =>
                  [p.merchant, p.status, p.delivered ?? p.expected ?? "", p.refund ?? ""].join(" "),
                ),
                `${data.review.length} items for review`,
              ].join("\n"),
            },
          ],
        };
      };
      registerAppResource(server, "Parcel tracker", uri, {}, () => ({
        contents: [
          {
            uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
          },
        ],
      }));
      registerAppTool(
        server,
        "list_parcels",
        {
          description: "Deliveries, returns, timeline and exceptions",
          inputSchema: z.object({}),
          annotations: { readOnlyHint: true },
          _meta: { ui: { resourceUri: uri } },
        },
        board,
      );
      server.registerTool(
        "get_parcel",
        {
          description: "Read one parcel timeline",
          inputSchema: z.object({ id: z.uuid() }),
          annotations: { readOnlyHint: true },
        },
        async ({ id }) => {
          const parcel = await store.parcel(id);
          return parcel
            ? {
                structuredContent: { parcel },
                content: [{ type: "text", text: JSON.stringify(parcel) }],
              }
            : fail(owner, "Unknown parcel");
        },
      );
      if (write) {
        server.registerTool(
          "review_parcel",
          {
            description: "Acknowledge one exception without applying its proposed change",
            inputSchema: z.object({ key: z.string().regex(/^[0-9a-f]{64}$/u) }),
          },
          async ({ key }) => {
            if (!(await store.dismiss(key))) {
              return fail(owner, "Unknown exception");
            }
            return await board();
          },
        );
      }
      return server;
    },
    { legacy: "stateless" },
  ).fetch(request);
};
type PreviewEnv = Env & { POSTHOG_PROJECT_KEY?: string; OUTCOME_MODE?: string };
interface Background {
  waitUntil: (p: Promise<unknown>) => void;
}
const worker = {
  scheduled: async (event: { cron: string }, env: PreviewEnv, ctx?: Background) => {
    if (event.cron === "0 */3 * * *") {
      const active = env.OUTCOME_MODE === "synthetic" || env.OUTCOME_MODE === "operational";
      await scheduledDemo(
        env,
        active ? capturePreview("parcel", env.POSTHOG_PROJECT_KEY, ctx) : undefined,
      );
    }
  },
  fetch: async (request: Request, env: Env) => {
    const u = new URL(request.url);
    if (
      u.origin !== env.ORIGIN ||
      (request.headers.has("Origin") && request.headers.get("Origin") !== env.ORIGIN)
    ) {
      return new Response(null, { status: 403 });
    }
    const auth = identity(env);
    if (["/", "/pair", "/mail", "/data", "/data/mail"].includes(u.pathname)) {
      if (request.method !== "GET") {
        return new Response(null, { status: 405 });
      }
      try {
        const session = await auth.api.getSession({ headers: request.headers });
        return await web(env, u.pathname, session?.user.id);
      } catch {
        return new Response("Temporarily unavailable", { status: 503 });
      }
    }
    if (u.pathname.startsWith("/api/auth/") || u.pathname.startsWith("/.well-known/")) {
      return await auth.handler(request);
    }
    if (["/sign-in", "/consent"].includes(u.pathname)) {
      return page(u.pathname);
    }
    return await requireMcpAuth(
      auth,
      async (authorizedRequest, claims) => {
        if (claims.sub === undefined || claims.sub === "") {
          return new Response(null, { status: 403 });
        }
        const member = await env.DB.prepare("SELECT tenant,role FROM members WHERE subject=?")
          .bind(claims.sub)
          .first<{ tenant: string; role: string }>();
        if (!member) {
          return new Response(null, { status: 403 });
        }
        const { tenant } = member;
        const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
        if (authorizedRequest.method !== "POST") {
          return new Response(null, { status: 405 });
        }
        try {
          if (u.pathname === "/mcp") {
            const clean = new Request(authorizedRequest);
            clean.headers.delete("Authorization");
            clean.headers.delete("Cookie");
            const response = await serve(
              request,
              clean,
              env,
              tenant,
              member.role === "owner" && scopes.includes("parcel:write"),
            );
            response.headers.set("Cache-Control", "no-store");
            return response;
          }
          return new Response(null, { status: 403 });
        } catch {
          return new Response("Request failed", { status: 503 });
        }
      },
      { resource: `${env.ORIGIN}/mcp`, requiredScopes: ["parcel:read"] },
    )(request);
  },
};

export default {
  scheduled: worker.scheduled,
  fetch: async (request: Request, env: PreviewEnv, ctx?: Background) => {
    if (env.OUTCOME_MODE !== "operational") {
      return await worker.fetch(request, env);
    }
    const probe =
      request.method === "POST" &&
      new URL(request.url).pathname === "/mcp" &&
      !request.headers.has("authorization");
    const capture = capturePreview(
      "parcel",
      env.POSTHOG_PROJECT_KEY,
      ctx,
      undefined,
      probe ? "probe" : false,
    );
    return await instrument("parcel", worker.fetch, capture)(request, env);
  },
};

import { drizzle } from "drizzle-orm/d1";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as S from "effect/Schema";

import { kitchenFacts } from "../src/kitchen";
import { gross } from "../src/scene";
import type { AuthBindings } from "./auth";
import type { DesignGrant } from "./mcp-access";
import { active, endpoint } from "./mcp-access";
import { kitchenApp, resourceUri } from "./mcp-app";
import type { RevisionStorage } from "./tenancy";
import { readRevision, designRevisions } from "./tenancy";

import { capture } from "@personal-apps/outcomes/capture";
import { rpcFailure } from "@personal-apps/outcomes/http";

interface Access {
  readonly failed?: () => void;
  readonly env: Pick<AuthBindings, "DB" | "APP_ORIGIN">;
  readonly storage: Pick<RevisionStorage, "get">;
  readonly grant: DesignGrant;
}
class CurrentDesign extends Context.Service<CurrentDesign, Access>()("House/CurrentDesign") {}
const Unavailable = S.TaggedStruct("RevisionUnavailable", {});
const unavailable = Unavailable.make({});

const id = S.String.check(S.isUUID(4));
const number = S.Int.check(S.isGreaterThan(0));
const pageSize = 10;
const shortList = S.Array(S.Struct({ id, number, createdAt: S.Int })).check(
  S.isMaxLength(pageSize),
);
const measurements = S.Struct({
  number,
  grossNewM2: S.Finite,
  kitchen: S.NullOr(
    S.Struct({
      floor: S.Finite,
      longest: S.Finite,
      total: S.Finite,
      reach: S.NullOr(S.Finite),
      vertical: S.Finite,
      overhead: S.Finite,
    }),
  ),
});
const list = Tool.make("list_revisions", {
  description:
    "Published revisions of this design, newest first. Pass nextBefore as before for another page. createdAt is Unix time in milliseconds.",
  parameters: S.Struct({ before: S.optionalKey(number) }),
  success: S.Struct({ revisions: shortList, nextBefore: S.NullOr(number) }),
  failure: Unavailable,
  dependencies: [CurrentDesign],
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const compare = Tool.make("compare_kitchens", {
  description:
    "Inspect one or compare two published revisions from list_revisions. Longest clear prep run, total worktop and fridge-to-sink reach are metres. Floor, gross new and vertical/overhead openings are m². Opening areas are indicative, not a daylight study. Missing measurements are null.",
  parameters: S.Struct({ revisionId: id, compareTo: S.optionalKey(id) }),
  success: S.Struct({ revisions: S.Array(measurements).check(S.isBetweenLength(1, 2)) }),
  failure: Unavailable,
  dependencies: [CurrentDesign],
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(Tool.Meta, { ui: { resourceUri } });

const tools = Toolkit.make(list, compare);

const authorized = function authorized<A>(read: (access: Access) => Promise<A>) {
  return Effect.gen(function* checkAccess() {
    const access = yield* CurrentDesign;
    const value = yield* Effect.tryPromise({
      try: async () => await read(access),
      catch: () => {
        access.failed?.();
        return unavailable;
      },
    });
    const permitted = yield* Effect.tryPromise({
      try: async () => await active(access.env, access.grant),
      catch: () => {
        access.failed?.();
        return unavailable;
      },
    });
    if (!permitted) {
      access.failed?.();
      return yield* Effect.fail(unavailable);
    }
    return value;
  });
};

const revisions = async function revisions({ env, grant }: Access, before?: number) {
  const page = await designRevisions(drizzle(env.DB), grant.sub, grant, before).limit(pageSize + 1);
  const last = page.at(pageSize - 1);
  if (page.length > pageSize && last === undefined) {
    throw new Error("Missing revision pagination boundary.");
  }
  return {
    revisions: page.slice(0, pageSize),
    nextBefore: page.length > pageSize ? (last?.number ?? null) : null,
  };
};

const rounded = (value: number) => Number(value.toFixed(2));
const measure = async function measure({ env, grant, storage }: Access, revisionId: string) {
  const record = await readRevision(
    { db: drizzle(env.DB), userId: grant.sub, storage },
    { ...grant, revisionId },
  );
  const k = kitchenFacts(record.document);
  return {
    number: record.number,
    grossNewM2: rounded(gross(record.document)),
    kitchen: k
      ? {
          floor: rounded(k.floor),
          longest: rounded(k.longest),
          total: rounded(k.total),
          reach: k.reach === undefined ? null : rounded(k.reach),
          vertical: rounded(k.vertical),
          overhead: rounded(k.overhead),
        }
      : null,
  };
};

const handlers = tools.toLayer({
  list_revisions: ({ before }) => authorized(async (access) => await revisions(access, before)),
  compare_kitchens: ({ revisionId, compareTo }) =>
    authorized(async (access) => {
      const ids = compareTo === undefined ? [revisionId] : [revisionId, compareTo];
      return { revisions: await Promise.all(ids.map(async (key) => await measure(access, key))) };
    }),
});

const registrations = Layer.merge(
  McpServer.toolkit(tools).pipe(Layer.provide(handlers)),
  McpServer.resource({
    name: "Kitchen comparison",
    uri: resourceUri,
    mimeType: "text/html;profile=mcp-app",
    content: Effect.succeed(kitchenApp),
  }),
);
const server = HttpRouter.toWebHandler(
  McpServer.layerHttpRequestScoped({
    name: "house-visualiser",
    version: "1.0.0",
    path: endpoint,
    protocols: [McpProtocol.v2026_07_28],
    registrations,
  }),
  { disableLogger: true },
);

export const serveMcp = async function serveMcp(request: Request, access: Access) {
  const headers = new Headers();
  for (const [key, value] of request.headers) {
    if (key === "accept" || key === "content-type" || key.startsWith("mcp-")) {
      headers.set(key, value);
    }
  }
  if (!capture) {
    return await server.handler(
      new Request(request, { headers }),
      Context.make(CurrentDesign, access),
    );
  }
  let failed = false;
  const response = await server.handler(
    new Request(request, { headers }),
    Context.make(CurrentDesign, {
      ...access,
      failed: () => {
        failed = true;
      },
    }),
  );
  return failed ? rpcFailure(response, capture) : response;
};

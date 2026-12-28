import { accountRouter, defineApp, toolAnnotations, withApprovals } from "apps";
import { mcpRouter } from "apps/mcp";

import { sigenApproval } from "./approval.js";
import { makeSigenProvider, sigenEndpoint } from "./provider.js";

export const makeSigenExecutor = (sigenMcpUrl: URL) => {
  const endpoint = sigenEndpoint(sigenMcpUrl);
  const sigen = makeSigenProvider(new URL(endpoint.href));

  return defineApp({ user: { accounts: { service: sigen.many() } } }, async (ctx) => ({
    tools: await accountRouter(
      ctx.user?.accounts.service ?? [],
      async (account) =>
        withApprovals(
          await mcpRouter({
            account,
            cache: ctx.cache,
            headers: account.headers(),
            signal: ctx.signal,
            staleFor: "5 minutes",
            url: endpoint.href,
          }),
          (tool, name) => sigenApproval(name, toolAnnotations(tool)?.readOnlyHint),
        ),
      { signal: ctx.signal },
    ),
  }));
};

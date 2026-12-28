import { bearer, defineProvider, object, secrets, string } from "apps";
import { mcpHealth } from "apps/mcp";

export const sigenEndpoint = (url: URL) => {
  if (
    url.protocol !== "https:" ||
    !/^sigen-api\.[a-z0-9-]+\.workers\.dev$/u.test(url.hostname) ||
    url.pathname !== "/mcp" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.port !== ""
  ) {
    throw new Error("Expected configured private Sigen MCP endpoint");
  }
  return Object.freeze({ href: url.href, hostname: url.hostname });
};

export const makeSigenProvider = (url: URL) => {
  const endpoint = sigenEndpoint(url);
  return defineProvider({
    auth: {
      serviceKey: secrets({
        fields: object({ token: string({ minLength: 64 }) }),
        label: "Private Sigen MCP service credential",
        request: ({ token }) => bearer(token),
      }),
    },
    health: async (check) => {
      await mcpHealth(check, {
        headers: check.account.headers(),
        url: endpoint.href,
      });
    },
    hosts: [endpoint.hostname],
    name: "Private Sigen MCP",
  });
};

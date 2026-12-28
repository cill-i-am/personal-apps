import { expect, it } from "vitest";
import { sigenEndpoint } from "./provider.js";

it("retains validated configured MCP destination after input URL mutation", () => {
  const url = new URL("https://sigen-api.synthetic.workers.dev/mcp");
  const endpoint = sigenEndpoint(url);
  url.hostname = "unapproved.invalid";
  expect(endpoint).toEqual({
    href: "https://sigen-api.synthetic.workers.dev/mcp",
    hostname: "sigen-api.synthetic.workers.dev",
  });
});
it.each([
  "http://sigen-api.synthetic.workers.dev/mcp",
  "https://another.synthetic.workers.dev/mcp",
  "https://sigen-api.synthetic.workers.dev/admin",
  "https://sigen-api.synthetic.workers.dev:8443/mcp",
  "https://user@sigen-api.synthetic.workers.dev/mcp",
  "https://sigen-api.synthetic.workers.dev/mcp?redirect=another",
  "https://sigen-api.synthetic.workers.dev/mcp#fragment",
])("rejects unapproved endpoint %s", (url) => {
  expect(() => sigenEndpoint(new URL(url))).toThrow(
    "Expected configured private Sigen MCP endpoint",
  );
});

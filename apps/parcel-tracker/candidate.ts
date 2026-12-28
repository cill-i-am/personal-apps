import { z } from "zod";
import type { Adapter } from "./app/adapters.ts";

const statuses = z.enum([
  "shipped",
  "out_for_delivery",
  "delivered",
  "delayed",
  "exception",
  "returned",
]);
const spec = z.strictObject({
  name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9 -]{1,39}$/u),
  documentation: z.url(),
  revision: z.string().min(1).max(40),
  code: z.string().regex(/^[A-Z0-9_]{1,32}$/u),
  status: statuses,
});
export const buildCandidate = (input: unknown, approvedDocs: ReadonlySet<string>) => {
  const s = spec.parse(input);
  const url = new URL(s.documentation);
  if (
    !approvedDocs.has(url.href) ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Check official reference independently");
  }
  const fixture = { code: s.code, time: "2026-01-01T10:00:00Z" };
  const scanSchema = z.strictObject({
    code: z.literal(s.code),
    time: z.iso.datetime(),
  });
  const adapter: Adapter = {
    detect: () => false,
    async fetchStatus(id) {
      if (id !== "SYNTHETIC-ONLY") {
        throw new Error("Offline candidate");
      }
      return await Promise.resolve(fixture);
    },
    normalize(raw) {
      const scan = scanSchema.parse(raw);
      return { status: s.status, at: scan.time, detail: s.status };
    },
  };
  return {
    adapter,
    fixture,
    provenance: { name: s.name, reference: url.href, revision: s.revision },
    active: false as const,
  };
};

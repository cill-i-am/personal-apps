import { describe, expect, it } from "vitest";

import { operations } from "../src/contracts.js";
import { sigenApproval } from "./approval.js";

const context = {
  signal: new AbortController().signal,
  toolInput: { mode: "always" },
  toolName: "approve_command",
};
describe("Sigen Executor approvals", () => {
  it("covers the complete API without trusting unknown or missing read hints", async () => {
    expect(new Set(operations.map(({ name }) => name)).size).toBe(57);
    const delegated = new Set(["prepare_command", "execute_command", "revoke_approval_grant"]);
    await Promise.all(
      operations.map(async ({ name, readOnly }) => {
        const call = { ...context, toolName: name };
        const prompt = "user-approval";
        expect(await sigenApproval(name, readOnly)(call)).toBe(
          name === "approve_command" ? prompt : "approved",
        );
        expect(await sigenApproval(name, undefined)(call)).toBe(
          delegated.has(name) ? "approved" : prompt,
        );
        expect(await sigenApproval(name, false)(call)).toBe(
          delegated.has(name) ? "approved" : prompt,
        );
      }),
    );
  });
  it("requires confirmation for approval and unknown operations regardless of remote hints", async () => {
    expect(await sigenApproval("approve_command", true)(context)).toBe("user-approval");
    expect(await sigenApproval("set_new_setting", true)(context)).toBe("user-approval");
  });
  it.each([
    ["prepare_command", false, "approved"],
    ["execute_command", false, "approved"],
    ["revoke_approval_grant", false, "approved"],
    ["get_command", true, "approved"],
    ["get_command", false, "user-approval"],
  ] as const)(
    "uses the registered policy for %s with hint %s even when context names another tool",
    async (name, hint, expected) => {
      expect(await sigenApproval(name, hint)(context)).toBe(expected);
    },
  );
});

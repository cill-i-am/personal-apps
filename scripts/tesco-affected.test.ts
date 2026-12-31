import { expect, test } from "vitest";
import { affectsWorkspace, workspacePaths } from "./workspace-affected.ts";

test("Tesco and its shared HTTP bridge form an independent verification target", () => {
  const app = "apps/tesco";
  const roots = workspacePaths("@meal-planner/tesco...");
  const selects = (path: string) => affectsWorkspace([path], roots, app);
  expect(roots).toContain("packages/native-http");
  expect(selects("apps/tesco/tesco.alchemy.ts")).toBe(true);
  expect(selects("apps/tesco/src/mcp/session-object.ts")).toBe(true);
  expect(selects("packages/native-http/src/index.ts")).toBe(true);
  expect(selects("pnpm-lock.yaml")).toBe(true);
  expect(selects("apps/tesco-other/src/index.ts")).toBe(false);
  expect(selects("apps/api/alchemy.run.ts")).toBe(false);
  expect(selects("apps/parcel-tracker/worker.ts")).toBe(false);
  expect(selects("apps/agent-board/src/worker.ts")).toBe(false);
  expect(() => affectsWorkspace([], [], app)).toThrow("Missing apps/tesco");
});

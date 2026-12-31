import { expect, test } from "vitest";
import { affectsWorkspace, workspacePaths } from "./workspace-affected.ts";
import { memory, memoryChanged } from "./memory-affected.ts";

test("Memory checks its actual workspace inputs but not unrelated app paths", () => {
  const units = workspacePaths("@personal/personal-memory...");
  expect(units).toContain(memory);
  expect(affectsWorkspace([`${memory}/worker.ts`], units, memory)).toBe(true);
  expect(affectsWorkspace([`${memory}/migrations/0001.sql`], units, memory)).toBe(true);
  expect(affectsWorkspace(["pnpm-lock.yaml"], units, memory)).toBe(true);
  expect(affectsWorkspace(["scripts/check-boundaries.ts"], units, memory)).toBe(true);
  expect(affectsWorkspace(["apps/parcel-tracker/worker.ts"], units, memory)).toBe(false);
  expect(memoryChanged(undefined)).toBe(true);
});

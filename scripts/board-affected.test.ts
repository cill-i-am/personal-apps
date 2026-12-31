import { expect, test } from "vitest";
import { affectsWorkspace, workspacePaths } from "./workspace-affected.ts";
import { board, boardChanged } from "./board-affected.ts";

test("Board selection is isolated and fails closed on unknown base or missing selection", () => {
  const units = workspacePaths("@personal/agent-board...");
  expect(units).toContain(board);
  expect(affectsWorkspace([`${board}/src/worker.ts`], units, board)).toBe(true);
  expect(affectsWorkspace(["apps/parcel-tracker/worker.ts"], units, board)).toBe(false);
  expect(affectsWorkspace(["packages/unrelated/index.ts"], units, board)).toBe(false);
  expect(affectsWorkspace(["pnpm-lock.yaml"], units, board)).toBe(true);
  expect(
    affectsWorkspace(["packages/shared/src/index.ts"], [...units, "packages/shared"], board),
  ).toBe(true);
  expect(() => affectsWorkspace([], [], board)).toThrow("Missing apps/agent-board");
  expect(boardChanged(undefined)).toBe(true);
  expect(boardChanged("0".repeat(40))).toBe(true);
});

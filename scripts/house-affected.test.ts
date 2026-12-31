import { expect, test } from "vitest";
import { affectsWorkspace, workspacePaths } from "./workspace-affected.ts";
import { house, houseChanged } from "./house-affected.ts";

test("House checks its actual workspace inputs but not unrelated app paths", () => {
  const units = workspacePaths("@personal/house-visualiser...");
  expect(units).toContain(house);
  expect(affectsWorkspace([`${house}/server/worker.ts`], units, house)).toBe(true);
  expect(affectsWorkspace([`${house}/migrations/0001_auth.sql`], units, house)).toBe(true);
  expect(affectsWorkspace(["pnpm-lock.yaml"], units, house)).toBe(true);
  expect(affectsWorkspace(["scripts/check-boundaries.ts"], units, house)).toBe(true);
  expect(affectsWorkspace(["apps/parcel-tracker/worker.ts"], units, house)).toBe(false);
  expect(houseChanged(undefined)).toBe(true);
});

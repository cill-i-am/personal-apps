import { expect, test } from "vitest";
import { affectsParcel, parcelChanged } from "./parcel-affected.ts";
import { workspacePaths } from "./workspace-affected.ts";

const parcel = "apps/parcel-tracker";
test("Parcel selection includes the workspace and its dependency closure", () => {
  const roots = workspacePaths("@personal/parcel-tracker...");
  expect(roots).toContain(parcel);
  expect(affectsParcel([`${parcel}/worker.ts`], roots)).toBe(true);
  expect(affectsParcel(["apps/parcel-tracker-other/worker.ts"], roots)).toBe(false);
  const integration = workspacePaths("@personal-apps/probe-integration...");
  expect(integration).toContain("packages/native-http");
  expect(affectsParcel(["packages/native-http/src/index.ts"], [parcel, ...integration])).toBe(true);
  expect(affectsParcel(["packages/unrelated/src/index.ts"], roots)).toBe(false);
});
test("shared build inputs, deletes and first pushes cannot silently skip Parcel", () => {
  for (const file of [
    "pnpm-lock.yaml",
    "scripts/check-boundaries.ts",
    ".github/workflows/verify.yml",
    "package.json",
    "tsconfig.json",
  ]) {
    expect(affectsParcel([file], [parcel])).toBe(true);
  }
  expect(affectsParcel([`${parcel}/old.ts`, "apps/elsewhere/new.ts"], [parcel])).toBe(true);
  expect(() => affectsParcel([], [])).toThrow("Missing apps/parcel-tracker");
  expect(parcelChanged("0".repeat(40))).toBe(true);
  expect(parcelChanged(undefined)).toBe(true);
});

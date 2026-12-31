import { expect, test } from "vitest";
import { affectsWorkspace, workspacePaths } from "./workspace-affected.ts";
import { sigen, sigenChanged } from "./sigen-affected.ts";

test("Sigen sees its real SDK closure and shared CI or dependency changes but not unrelated apps", () => {
  const units = workspacePaths("@personal/sigen-api...");
  expect(units).toContain(sigen);
  expect(units).toContain("packages/native-http");
  expect(affectsWorkspace(["packages/native-http/src/body.ts"], units, sigen)).toBe(true);
  expect(units).toContain("packages/sigen");
  expect(affectsWorkspace([`${sigen}/src/worker.ts`], units, sigen)).toBe(true);
  expect(affectsWorkspace(["packages/sigen/src/controls.ts"], units, sigen)).toBe(true);
  expect(affectsWorkspace(["patches/alchemy-cloudflare-LICENSE"], units, sigen)).toBe(true);
  expect(affectsWorkspace(["pnpm-lock.yaml"], units, sigen)).toBe(true);
  expect(affectsWorkspace(["apps/parcel-tracker/worker.ts"], units, sigen)).toBe(false);
  expect(affectsWorkspace(["apps/agent-board/src/worker.ts"], units, sigen)).toBe(false);
  expect(() => affectsWorkspace([], [], sigen)).toThrow("Missing apps/sigen-api");
  expect(sigenChanged(undefined)).toBe(true);
  expect(sigenChanged("0".repeat(40))).toBe(true);
});

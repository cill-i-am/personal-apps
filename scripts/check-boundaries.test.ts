import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

interface FixtureUnit {
  path: string;
  name: string;
  deps: Record<string, string>;
  source: string;
}

const runBoundaryFixture = (
  injectedSource: string,
  sharedDeps: Record<string, string> = {},
  extraUnits: FixtureUnit[] = [],
) => {
  const root = mkdtempSync(path.resolve(tmpdir(), "personal-apps-boundary-"));
  try {
    const units: FixtureUnit[] = [
      {
        path: "apps/first",
        name: "@sample/first",
        deps: { "@sample/shared": "workspace:*" },
        source: 'import "@sample/shared";',
      },
      { path: "apps/second", name: "@sample/second", deps: {}, source: "export const value = 2;" },
      { path: "packages/shared", name: "@sample/shared", deps: sharedDeps, source: injectedSource },
      ...extraUnits,
    ];
    for (const unit of units) {
      const target = path.resolve(root, unit.path);
      mkdirSync(target, { recursive: true });
      writeFileSync(
        path.resolve(target, "package.json"),
        JSON.stringify({ name: unit.name, dependencies: unit.deps }),
      );
      writeFileSync(path.resolve(target, "index.ts"), unit.source);
    }
    return spawnSync(
      process.execPath,
      [fileURLToPath(new URL("check-boundaries.ts", import.meta.url)), root],
      { encoding: "utf-8" },
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
};

it("accepts a declared app-to-package import", () => {
  expect(runBoundaryFixture("export const value = 1;").status).toBe(0);
});

it("rejects a package importing a private app over the actual command line", () => {
  const result = runBoundaryFixture('export { value } from "@sample/second";');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("forbidden dependency direction");
  expect(result.stderr).toContain("dependency not declared");
});

it("rejects a cross-package relative dynamic import over the actual command line", () => {
  const result = runBoundaryFixture(
    'export const load = () => import("../../apps/first/index.ts");',
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("cross-package relative import");
});

const helper = (source: string, deps: Record<string, string> = {}) => ({
  path: "packages/helpers",
  name: "@sample/helpers",
  deps,
  source,
});

it("accepts an acyclic declared package-to-package import", () => {
  const result = runBoundaryFixture(
    'import "@sample/helpers";',
    { "@sample/helpers": "workspace:*" },
    [helper("export const value = 2;")],
  );
  expect(result.status).toBe(0);
});

it("rejects declared package cycles through the actual workspace command", () => {
  const result = runBoundaryFixture(
    'import "@sample/helpers";',
    { "@sample/helpers": "workspace:*" },
    [helper('import "@sample/shared";', { "@sample/shared": "workspace:*" })],
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(
    /package dependency cycle: @sample\/(?<cycle>helpers → @sample\/shared → @sample\/helpers|shared → @sample\/helpers → @sample\/shared)/u,
  );
});

it("rejects a declared package cycle before it appears in source imports", () => {
  const result = runBoundaryFixture(
    "export const value = 1;",
    { "@sample/helpers": "workspace:*" },
    [helper("export const value = 2;", { "@sample/shared": "workspace:*" })],
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("package dependency cycle:");
});

it("detects a cycle in static package imports even with missing manifest declarations", () => {
  const result = runBoundaryFixture('import "@sample/helpers";', {}, [
    helper('import "@sample/shared";'),
  ]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("dependency not declared");
  expect(result.stderr).toContain("package dependency cycle:");
});

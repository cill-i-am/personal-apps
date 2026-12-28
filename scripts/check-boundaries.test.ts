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
  exports?: Record<string, string>;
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
        JSON.stringify({ name: unit.name, dependencies: unit.deps, exports: unit.exports }),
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

const exportedHelper = (source = "export const value = 2;") => ({
  ...helper(source),
  exports: { "./public": "./index.ts", "./wildcard/*": "./src/*", "./escape": "../private.ts" },
});

it("accepts an exact declared package export", () => {
  expect(
    runBoundaryFixture('import "@sample/helpers/public";', { "@sample/helpers": "workspace:*" }, [
      exportedHelper(),
    ]).status,
  ).toBe(0);
});

it.each(["private", "publci", "wildcard/private", "escape"])(
  "rejects undeclared or nonliteral subpath %s",
  (subpath) => {
    const result = runBoundaryFixture(
      `import "@sample/helpers/${subpath}";`,
      { "@sample/helpers": "workspace:*" },
      [exportedHelper()],
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("declared package export");
  },
);

it("rejects private self-import subpath", () => {
  const result = runBoundaryFixture("export const value = 1;", {}, [
    exportedHelper('import "@sample/helpers/private";'),
  ]);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("declared package export");
});

it("detects cycles with an exported subpath dependency", () => {
  const result = runBoundaryFixture(
    'import "@sample/helpers/public";',
    { "@sample/helpers": "workspace:*" },
    [{ ...exportedHelper('import "@sample/shared";'), deps: { "@sample/shared": "workspace:*" } }],
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("package dependency cycle:");
});

it("rejects the pinned third-party expression in any unrelated file", () => {
  const result = runBoundaryFixture(
    'export const load = () => import(new URL("ApplyMigrations.js", import.meta.resolve("@alchemy.run/cloudflare/D1")).href);',
    { "@alchemy.run/cloudflare": "2.0.0-beta.87" },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Unresolved dynamic import");
});

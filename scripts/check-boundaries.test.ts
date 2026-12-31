import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { checkWorkspace } from "./check-boundaries.ts";

interface FixtureUnit {
  path: string;
  name: string;
  deps: Record<string, string>;
  source: string;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  exports?: Record<string, unknown>;
}

const boundaryFixture =
  <T>(run: (root: string) => T) =>
  (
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
        {
          path: "apps/second",
          name: "@sample/second",
          deps: {},
          source: "export const value = 2;",
        },
        {
          path: "packages/shared",
          name: "@sample/shared",
          deps: sharedDeps,
          source: injectedSource,
        },
        ...extraUnits,
      ];
      for (const unit of units) {
        const target = path.resolve(root, unit.path);
        mkdirSync(target, { recursive: true });
        writeFileSync(
          path.resolve(target, "package.json"),
          JSON.stringify({
            name: unit.name,
            dependencies: unit.deps,
            peerDependencies: unit.peerDependencies,
            optionalDependencies: unit.optionalDependencies,
            exports: unit.exports,
          }),
        );
        writeFileSync(path.resolve(target, "index.ts"), unit.source);
      }
      return run(root);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  };

const runCli = boundaryFixture((root) =>
  spawnSync(
    process.execPath,
    [fileURLToPath(new URL("check-boundaries.ts", import.meta.url)), root],
    { encoding: "utf-8" },
  ),
);
const runBoundaryFixture = boundaryFixture((root) => checkWorkspace(root).join("\n"));

it("accepts a declared app-to-package import", () => {
  expect(runCli("export const value = 1;").status).toBe(0);
});

it("rejects a package importing a private app over the actual command line", () => {
  const result = runCli('export { value } from "@sample/second";');
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("forbidden dependency direction");
  expect(result.stderr).toContain("dependency not declared");
});

it("rejects a cross-package relative dynamic import over the actual command line", () => {
  const result = runCli('export const load = () => import("../../apps/first/index.ts");');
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
  expect(result).toBe("");
});

it("rejects declared package cycles through the actual workspace command", () => {
  const result = runCli('import "@sample/helpers";', { "@sample/helpers": "workspace:*" }, [
    helper('import "@sample/shared";', { "@sample/shared": "workspace:*" }),
  ]);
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
  expect(result).toContain("package dependency cycle:");
});

it("detects a cycle in static package imports even with missing manifest declarations", () => {
  const result = runBoundaryFixture('import "@sample/helpers";', {}, [
    helper('import "@sample/shared";'),
  ]);
  expect(result).toContain("dependency not declared");
  expect(result).toContain("package dependency cycle:");
});

const exportedHelper = (source = "export const value = 2;") => ({
  ...helper(source),
  exports: { "./public": "./index.ts", "./wildcard/*": "./src/*", "./escape": "../private.ts" },
});

it("accepts an exact declared package export", () => {
  expect(
    runBoundaryFixture('import "@sample/helpers/public";', { "@sample/helpers": "workspace:*" }, [
      exportedHelper(),
    ]),
  ).toBe("");
});

it.each(["private", "publci", "wildcard/private", "escape"])(
  "rejects undeclared or nonliteral subpath %s",
  (subpath) => {
    const result = runCli(
      `import "@sample/helpers/${subpath}";`,
      { "@sample/helpers": "workspace:*" },
      [exportedHelper()],
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("declared package export");
  },
);

it("rejects private self-import subpath", () => {
  const result = runCli("export const value = 1;", {}, [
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
  expect(result).toContain("package dependency cycle:");
});

it("rejects the pinned third-party expression in any unrelated file", () => {
  const result = runCli(
    'export const load = () => import(new URL("ApplyMigrations.js", import.meta.resolve("@alchemy.run/cloudflare/D1")).href);',
    { "@alchemy.run/cloudflare": "2.0.0-beta.87" },
  );
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Unresolved dynamic import");
});

const conditionalHelper = (target: unknown, source = "export const value = 2;") => ({
  ...helper(source),
  exports: { "./public": target },
});

const conditionalTarget = {
  types: "./dist/index.d.ts",
  import: "./dist/index.js",
  require: "./dist/index.js",
};

it("accepts a declared subpath with literal types, import and require conditions", () => {
  expect(
    runBoundaryFixture('import "@sample/helpers/public";', { "@sample/helpers": "workspace:*" }, [
      conditionalHelper(conditionalTarget),
    ]),
  ).toBe("");
});

it.each([
  { types: "./dist/index.d.ts", import: "./dist/*" },
  { types: "./dist/index.d.ts", import: "../other.ts" },
  { import: "./dist/../private.ts" },
  { import: "./dist/%2e%2e/private.ts" },
  { import: "./node_modules/other/index.js" },
  { import: "./dist/NODE_MODULES/index.js" },
  { import: ".//other.ts" },
  { import: "./dist/./other.ts" },
  { import: "./dist/index.js?query" },
  { import: "./dist/index.js#fragment" },
  { import: "./dist/index.js", secret: "./dist/secret.js" },
  { import: "./dist/index.js", "./nested": "./dist/secret.js" },
  { import: { types: "./dist/index.d.ts" } },
  { types: "./dist/index.d.ts" },
  { require: "./dist/index.js" },
  { import: null },
  { import: 123 },
  {},
  null,
])("rejects malformed or unsafe conditional export %j", (target) => {
  const result = runBoundaryFixture(
    'import "@sample/helpers/public";',
    { "@sample/helpers": "workspace:*" },
    [conditionalHelper(target)],
  );
  expect(result).toContain("declared package export");
});

it("does not grant access to undeclared private subpaths via a public conditional export", () => {
  const result = runBoundaryFixture(
    'import "@sample/helpers/dist/index.js";',
    { "@sample/helpers": "workspace:*" },
    [conditionalHelper(conditionalTarget)],
  );
  expect(result).toContain("declared package export");
});

it("does not grant private self-import access through a conditional export", () => {
  const result = runBoundaryFixture("export const value = 1;", {}, [
    conditionalHelper(conditionalTarget, 'import "@sample/helpers/private";'),
  ]);
  expect(result).toContain("declared package export");
});

it("rejects a cycle involving a conditional subpath", () => {
  const result = runBoundaryFixture(
    'import "@sample/helpers/public";',
    { "@sample/helpers": "workspace:*" },
    [
      {
        ...conditionalHelper(conditionalTarget, 'import "@sample/shared";'),
        deps: { "@sample/shared": "workspace:*" },
      },
    ],
  );
  expect(result).toContain("package dependency cycle:");
});

it("rejects an app-to-app conditional subpath import", () => {
  const result = runBoundaryFixture("export const value = 1;", {}, [
    {
      path: "apps/third",
      name: "@sample/third",
      deps: { "@sample/fourth": "workspace:*" },
      source: 'import "@sample/fourth/public";',
    },
    {
      path: "apps/fourth",
      name: "@sample/fourth",
      deps: {},
      exports: { "./public": conditionalTarget },
      source: "export const value = 3;",
    },
  ]);
  expect(result).toContain("forbidden dependency direction");
  expect(result).not.toContain("declared package export");
});

it("rejects conditional alternatives expressed as an array", () => {
  const result = runBoundaryFixture(
    'import "@sample/helpers/public";',
    { "@sample/helpers": "workspace:*" },
    [conditionalHelper(["./dist/index.js"])],
  );
  expect(result).toContain("declared package export");
});

it("accepts a literal default branch without accepting undeclared private targets", () => {
  const result = runBoundaryFixture(
    'import "@sample/helpers/public";',
    { "@sample/helpers": "workspace:*" },
    [conditionalHelper({ types: "./dist/index.d.ts", default: "./dist/index.js" })],
  );
  expect(result).toBe("");
});

it.each([
  { ".": { types: "./dist/index.d.ts" } },
  { ".": { require: "./dist/index.cjs" } },
  { "./public": conditionalTarget },
  { ".": { import: "../other/private.js" } },
])("rejects a bare import without an ESM root %o", (exports) => {
  const result = runBoundaryFixture(
    'import "@sample/helpers";',
    { "@sample/helpers": "workspace:*" },
    [{ ...helper("export const value = 3;"), exports }],
  );
  expect(result).toContain("declared package export");
});
it("permits an explicit root that supports ESM", () => {
  const result = runBoundaryFixture(
    'import "@sample/helpers";',
    { "@sample/helpers": "workspace:*" },
    [{ ...helper("export const value = 3;"), exports: { ".": conditionalTarget } }],
  );
  expect(result).toBe("");
});

it.each(["@sample/helpers", "@sample/helpers/public"])(
  "rejects mixed condition and subpath keys for %s",
  (specifier) => {
    const result = runBoundaryFixture(
      `import "${specifier}";`,
      { "@sample/helpers": "workspace:*" },
      [
        {
          ...helper("export const value = 3;"),
          exports: {
            ".": conditionalTarget,
            "./public": conditionalTarget,
            import: "./dist/index.js",
          },
        },
      ],
    );
    expect(result).toContain("declared package export");
  },
);

it.each([{ import: "./dist/index.js" }, { default: "./dist/index.js" }])(
  "accepts conditional root shorthand %o",
  (exports) => {
    const result = runBoundaryFixture(
      'import "@sample/helpers";',
      { "@sample/helpers": "workspace:*" },
      [{ ...helper("export const value = 3;"), exports }],
    );
    expect(result).toBe("");
  },
);

it.each(["packages", "apps"])("rejects a manifest-only edge from %s to an app", (kind) => {
  const unit = {
    ...helper("export {};", { "@sample/second": "workspace:*" }),
    path: `${kind}/helpers`,
  };
  expect(runBoundaryFixture("export {};", {}, [unit])).toContain(
    "@sample/helpers → @sample/second: forbidden dependency direction",
  );
});

it.each(["peerDependencies", "optionalDependencies"])(
  "includes %s in cycle checks without a source import",
  (field) => {
    const unit = { ...helper("export {};"), [field]: { "@sample/shared": "workspace:*" } };
    expect(
      runBoundaryFixture("export {};", { "@sample/helpers": "workspace:*" }, [unit]),
    ).toContain("package dependency cycle");
    expect(runBoundaryFixture("export {};", {}, [unit])).toBe("");
  },
);

it("rejects duplicate workspace names before resolving imports", () => {
  expect(
    runBoundaryFixture("export {};", {}, [{ ...helper("export {};"), name: "@sample/shared" }]),
  ).toContain("duplicate workspace name: @sample/shared");
});

it.each([
  'import "posthog-js";',
  'export * from "posthog-node";',
  'void import("@posthog/core/subpath");',
])("blocks direct analytics SDK use: %s", (source) => {
  expect(runBoundaryFixture(source)).toContain("direct analytics SDK import");
});
it("permits unrelated identifiers and documentation", () => {
  expect(
    runBoundaryFixture('import "posthog-js-tools"; export const example = "posthog-node";'),
  ).toBe("");
});

it("detects an analytics SDK behind a package-manager alias", () => {
  expect(runBoundaryFixture('import "metrics";', { metrics: "npm:posthog-node@1.2.3" })).toContain(
    "direct analytics SDK",
  );
  expect(runBoundaryFixture('import "metrics";', { metrics: "npm:posthog-node-test@1.2.3" })).toBe(
    "",
  );
});
it("identifies literal CommonJS analytics loads without matching prose", () => {
  expect(runBoundaryFixture('const sdk = require("posthog-js");')).toContain(
    "direct analytics SDK",
  );
  expect(runBoundaryFixture("const example = 'require(\"posthog-js\")';")).toBe("");
});

import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { pathToFileURL } from "node:url";
import { parseSync, Visitor } from "oxc-parser";

const categories = ["apps", "packages", "fixtures"] as const;
type Category = (typeof categories)[number];

const isExplicitRelativePath = (target: unknown): target is string =>
  typeof target === "string" &&
  target.startsWith("./") &&
  !/[*\\%?#]/u.test(target) &&
  !target.includes("\u0000") &&
  !target
    .split("/")
    .slice(1)
    .some((part) => ["", ".", "..", "node_modules"].includes(part.toLowerCase()));

const supportedExportConditions = new Set(["types", "import", "require", "default"]);

const isExplicitExportTarget = (target: unknown) => {
  if (isExplicitRelativePath(target)) {
    return true;
  }
  if (typeof target !== "object" || target === null || Array.isArray(target)) {
    return false;
  }
  const entries = Object.entries(target);
  return (
    (Object.hasOwn(target, "import") || Object.hasOwn(target, "default")) &&
    entries.every(
      ([condition, value]: [string, unknown]) =>
        supportedExportConditions.has(condition) && isExplicitRelativePath(value),
    )
  );
};

const analytics = /^(?:posthog-js|posthog-node|@posthog\/[^/@]+)(?:\/|@|$)/u;
const readManifest = (path: string) => {
  const value: unknown = JSON.parse(readFileSync(path, "utf-8"));
  if (
    typeof value !== "object" ||
    value === null ||
    !("name" in value) ||
    typeof value.name !== "string"
  ) {
    throw new Error(`Missing workspace package name: ${path}`);
  }
  const names = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ] as const;
  const vendorAliases = new Set<string>();
  const deps = names.flatMap((name) => {
    const entry: unknown = Object.getOwnPropertyDescriptor(value, name)?.value;
    if (typeof entry !== "object" || entry === null) {
      return [];
    }
    for (const [alias, spec] of Object.entries(entry)) {
      if (typeof spec === "string" && spec.startsWith("npm:") && analytics.test(spec.slice(4))) {
        vendorAliases.add(alias);
      }
    }
    return Object.keys(entry);
  });
  const exports: unknown = Object.getOwnPropertyDescriptor(value, "exports")?.value;
  const publicSubpaths = new Set<string>();
  if (exports === undefined || isExplicitExportTarget(exports)) {
    publicSubpaths.add("");
  } else if (
    typeof exports === "object" &&
    exports !== null &&
    !Array.isArray(exports) &&
    Object.keys(exports).every((key) => key.startsWith("."))
  ) {
    for (const [key, target] of Object.entries(exports)) {
      if ((key === "." || isExplicitRelativePath(key)) && isExplicitExportTarget(target)) {
        publicSubpaths.add(key.slice(1));
      }
    }
  }
  return { name: value.name, vendorAliases, dependencies: new Set(deps), publicSubpaths };
};

const directories = (path: string) => {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
};

const workspaceFiles: (directory: string) => string[] = (path) =>
  directories(path).flatMap((entry) => {
    if (entry.name.startsWith(".") || ["node_modules", "dist", "coverage"].includes(entry.name)) {
      return [];
    }
    const file = nodePath.resolve(path, entry.name);
    if (entry.isDirectory()) {
      return workspaceFiles(file);
    }
    return entry.isFile() && /\.(?:[cm]?[jt]sx?)$/u.test(file) ? [file] : [];
  });

const imports = (file: string) => {
  const content = readFileSync(file, "utf-8");
  const parsed = parseSync(file, content);
  const { module, errors } = parsed;
  if (errors.length > 0) {
    throw new Error(`Cannot check imports in ${file}: ${errors[0]?.message}`);
  }
  const required: string[] = [];
  if (content.includes("require")) {
    const visitor = new Visitor({
      CallExpression(call) {
        const [target] = call.arguments;
        if (
          call.callee.type === "Identifier" &&
          call.callee.name === "require" &&
          target?.type === "Literal" &&
          typeof target.value === "string"
        ) {
          required.push(target.value);
        }
      },
    });
    visitor.visit(parsed.program);
  }
  const dynamic = module.dynamicImports.map((entry) => {
    const span = entry.moduleRequest;
    const value = content.slice(span.start, span.end);
    const literal = /^(?<quote>["'])(?<specifier>[^"'\\]+)\k<quote>$/u.exec(value)?.groups
      ?.specifier;
    if (literal === undefined) {
      throw new Error(`Unresolved dynamic import in ${file}: ${value}`);
    }
    return literal;
  });
  return [
    ...module.staticImports.map((entry) => entry.moduleRequest.value),
    ...module.staticExports.flatMap((entry) =>
      entry.entries.flatMap((item) =>
        item.moduleRequest === null ? [] : [item.moduleRequest.value],
      ),
    ),
    ...dynamic,
    ...required,
  ];
};

const within = (root: string, file: string) => {
  const path = nodePath.relative(root, file);
  return path !== ".." && !path.startsWith(`..${nodePath.sep}`);
};

const unitsAt = (root: string) =>
  categories.flatMap((kind) =>
    directories(nodePath.resolve(root, kind))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => {
        const path = nodePath.resolve(root, kind, entry.name);
        return { kind, path, ...readManifest(nodePath.resolve(path, "package.json")) };
      }),
  );

const directionAllowed = (source: Category, target: Category) => {
  if (source === "packages" || source === "apps") {
    return target === "packages";
  }
  return target === "packages" || target === "fixtures";
};

const findPackageCycles = (graph: ReadonlyMap<string, ReadonlySet<string>>) => {
  const completed = new Set<string>();
  const active = new Set<string>();
  const route: string[] = [];
  const cycles: string[] = [];
  const visit: (name: string) => void = (name) => {
    if (active.has(name)) {
      cycles.push(
        `package dependency cycle: ${[...route.slice(route.indexOf(name)), name].join(" → ")}`,
      );
      return;
    }
    if (completed.has(name)) {
      return;
    }
    active.add(name);
    route.push(name);
    for (const target of graph.get(name) ?? []) {
      visit(target);
    }
    route.pop();
    active.delete(name);
    completed.add(name);
  };
  for (const name of graph.keys()) {
    visit(name);
  }
  return cycles;
};

const checkManifests = (units: ReturnType<typeof unitsAt>) => {
  const findings: string[] = [];
  const byName = new Map<string, (typeof units)[number]>();
  for (const unit of units) {
    if (byName.has(unit.name)) {
      findings.push(
        `duplicate workspace name: ${unit.name}. Give each workspace a unique package name.`,
      );
    }
    byName.set(unit.name, unit);
  }
  for (const unit of units) {
    for (const alias of unit.vendorAliases) {
      findings.push(
        `${unit.name} → ${alias}: direct analytics SDK alias. Use the reviewed outcomes boundary.`,
      );
    }
    for (const dependency of unit.dependencies) {
      const target = byName.get(dependency);
      if (target && !directionAllowed(unit.kind, target.kind)) {
        findings.push(
          `${unit.name} → ${dependency}: forbidden dependency direction. Remove the manifest edge or move reusable code into a package.`,
        );
      }
    }
  }
  return findings;
};

export const checkWorkspace = (root: string) => {
  const units = unitsAt(root);
  const findings = checkManifests(units);
  const packages = units.filter((unit) => unit.kind === "packages");
  const packageNames = new Set(packages.map((unit) => unit.name));
  const packageGraph = new Map(
    packages.map((unit) => [
      unit.name,
      new Set([...unit.dependencies].filter((dependency) => packageNames.has(dependency))),
    ]),
  );
  for (const unit of units) {
    for (const file of workspaceFiles(unit.path)) {
      let resolvedImports: string[];
      try {
        resolvedImports = imports(file);
      } catch (error) {
        findings.push(error instanceof Error ? error.message : String(error));
        continue;
      }
      for (const name of resolvedImports) {
        const location = `${nodePath.relative(root, file)} → ${name}`;
        if (analytics.test(name)) {
          findings.push(
            `${location}: direct analytics SDK import. Use the reviewed outcomes boundary.`,
          );
        }
        if (name.startsWith(".") || name.startsWith("/")) {
          if (!within(unit.path, nodePath.resolve(nodePath.dirname(file), name))) {
            findings.push(`${location}: cross-package relative import`);
          }
          continue;
        }
        const target = units.find(
          (candidate) => name === candidate.name || name.startsWith(`${candidate.name}/`),
        );
        if (target === undefined) {
          continue;
        }
        if (!target.publicSubpaths.has(name.slice(target.name.length))) {
          findings.push(`${location}: import through declared package export`);
        }
        if (target.name === unit.name) {
          continue;
        }
        if (target.kind === "packages") {
          packageGraph.get(unit.name)?.add(target.name);
        }
        if (!directionAllowed(unit.kind, target.kind)) {
          findings.push(`${location}: forbidden dependency direction`);
        }
        if (!unit.dependencies.has(target.name)) {
          findings.push(`${location}: dependency not declared`);
        }
      }
    }
  }
  return [...findings, ...findPackageCycles(packageGraph)];
};

const [, invoked] = process.argv;
if (invoked !== undefined && import.meta.url === pathToFileURL(invoked).href) {
  const root = nodePath.resolve(process.argv[2] ?? process.cwd());
  const findings = checkWorkspace(root);
  if (findings.length === 0) {
    console.log("Workspace dependency boundaries passed");
  } else {
    console.error(findings.join("\n"));
    process.exitCode = 1;
  }
}

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { Diagnostic } from "./recognize.mts";
import { inspect } from "./recognize.mts";

const pkg = "packages/effect-ui-route-tree";
const objectValue = (value: unknown) => typeof value === "object" && value !== null;
const positive = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const validLabel = (label: unknown) => {
  if (!objectValue(label) || !("span" in label) || !objectValue(label.span)) {
    return false;
  }
  const { span } = label;
  return (
    "line" in span &&
    positive(span.line) &&
    "column" in span &&
    positive(span.column) &&
    "offset" in span &&
    typeof span.offset === "number" &&
    Number.isSafeInteger(span.offset) &&
    span.offset >= 0 &&
    "length" in span &&
    typeof span.length === "number" &&
    Number.isSafeInteger(span.length) &&
    span.length >= 0 &&
    Number.isSafeInteger(span.offset + span.length)
  );
};
const nonEmpty = (value: unknown) => typeof value === "string" && value.trim().length > 0;
const validDiagnostic = (value: unknown): value is Diagnostic =>
  objectValue(value) &&
  "message" in value &&
  nonEmpty(value.message) &&
  "filename" in value &&
  nonEmpty(value.filename) &&
  "code" in value &&
  nonEmpty(value.code) &&
  "severity" in value &&
  (value.severity === "error" || value.severity === "warning") &&
  "labels" in value &&
  Array.isArray(value.labels) &&
  value.labels.length > 0 &&
  value.labels.every(validLabel);

export const decode = (stdout: string, status: number) => {
  const raw: unknown = JSON.parse(stdout);
  if (
    (status !== 0 && status !== 1) ||
    !objectValue(raw) ||
    !("number_of_rules" in raw) ||
    !positive(raw.number_of_rules) ||
    !("number_of_files" in raw) ||
    typeof raw.number_of_files !== "number" ||
    !Number.isSafeInteger(raw.number_of_files) ||
    raw.number_of_files < 1 ||
    !("diagnostics" in raw) ||
    !Array.isArray(raw.diagnostics) ||
    !raw.diagnostics.every(validDiagnostic) ||
    (status === 1) !== raw.diagnostics.length > 0
  ) {
    throw new Error("Incomplete lint");
  }
  return { ...raw, diagnostics: raw.diagnostics };
};
export const lint = (root: string, paths: string[]) => {
  for (const [key, version] of Object.entries({
    "@interfere/landmines": "0.1.1",
    oxlint: "1.94.0",
    ultracite: "8.3.1",
  })) {
    const manifest: unknown = JSON.parse(
      readFileSync(path.resolve(root, "node_modules", key, "package.json"), "utf-8"),
    );
    if (!objectValue(manifest) || !("version" in manifest) || manifest.version !== version) {
      throw new Error("Tooling pin changed");
    }
  }
  const r = spawnSync(
    "./node_modules/.bin/oxlint",
    [
      "--type-aware",
      "--type-check",
      "--deny-warnings",
      "--report-unused-disable-directives",
      "--format",
      "json",
      ...paths,
    ],
    {
      cwd: root,
      encoding: "utf-8",
      env: { ...process.env, OXLINT_TSGOLINT_PATH: "./node_modules/.bin/tsrs-lint" },
    },
  );
  if (r.error !== undefined || r.stderr !== "" || (r.status !== 0 && r.status !== 1)) {
    throw new Error(r.error?.message ?? (r.stderr === "" ? "Lint failed" : r.stderr));
  }
  return decode(r.stdout, r.status);
};
export const evaluate = (root: string) => {
  const types = spawnSync("./node_modules/.bin/tsrs", ["-p", `${pkg}/tsconfig.json`, "--noEmit"], {
    cwd: root,
    encoding: "utf-8",
  });
  if (types.status !== 0 || types.error !== undefined) {
    throw new Error(
      types.error?.message ?? [types.stdout, types.stderr, "TSRS failed"].find(nonEmpty),
    );
  }
  const raw = lint(root, ["."]);
  return assess(raw, inspect(path.resolve(root, pkg)));
};
export const assess = (raw: ReturnType<typeof decode>, check: ReturnType<typeof inspect>) => {
  const decisions = raw.diagnostics.map((d) =>
    d.filename === `${pkg}/src/core.ts` ? check(d) : undefined,
  );
  const accepted = decisions.filter(nonEmpty);
  const expected = [
    "literal discriminant",
    "fromDeps",
    "provide",
    "independent",
    "internal export",
  ];
  if (accepted.length !== expected.length || !expected.every((label) => accepted.includes(label))) {
    throw new Error("Ambiguous correction");
  }
  return { raw, decisions, remaining: raw.diagnostics.filter((_, i) => !nonEmpty(decisions[i])) };
};
if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const report = evaluate(process.cwd());
  console.log(JSON.stringify(report));
  if (report.remaining.length > 0) {
    process.exitCode = 1;
  }
}

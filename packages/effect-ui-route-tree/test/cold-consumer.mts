import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tsc } from "../tooling/compiler.mts";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
type Compile = (
  path: string,
  exact?: boolean,
  ...related: string[]
) => import("node:child_process").SpawnSyncReturns<string>;
interface Consumer {
  readonly file: (name: string, text: string) => string;
  readonly compile: Compile;
  readonly dir: string;
}
export const coldConsumer = (body: (consumer: Consumer) => void) => {
  const dir = mkdtempSync(nodePath.join(root, "dist", ".readme-consumer-"));
  try {
    writeFileSync(
      nodePath.join(dir, "package.json"),
      JSON.stringify({ name: "readme-consumer", private: true, type: "module" }),
    );
    mkdirSync(nodePath.join(dir, "node_modules"));
    symlinkSync(root, nodePath.join(dir, "node_modules", "effect-ui-route-tree"), "junction");
    const file = (name: string, text: string) => {
      const path = nodePath.join(dir, `${name}.mts`);
      writeFileSync(path, text);
      return path;
    };
    const compile: Compile = (path, exact = true, ...related) =>
      spawnSync(
        process.execPath,
        [
          tsc,
          "--ignoreConfig",
          "--noEmit",
          "--strict",
          "--noUncheckedIndexedAccess",
          "--exactOptionalPropertyTypes",
          String(exact),
          "--skipLibCheck",
          "--verbatimModuleSyntax",
          "--target",
          "ES2023",
          "--module",
          "NodeNext",
          "--moduleResolution",
          "NodeNext",
          path,
          ...related,
        ],
        { cwd: dir, encoding: "utf-8" },
      );
    body({ file, compile, dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
export const assertCompiles = (compile: Compile, path: string, ...related: string[]) => {
  for (const exact of [true, false]) {
    const result = compile(path, exact, ...related);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
};

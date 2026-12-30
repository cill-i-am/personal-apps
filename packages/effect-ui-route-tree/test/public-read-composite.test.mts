import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tsc } from "../tooling/compiler.mts";
import nodePath from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

await test("the documented public preview key reuses decoded aliases and separates physical reads", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const readme = readFileSync(nodePath.join(root, "README.md"), "utf-8");
  const code = readme
    .split("\n### Build a composite public read key\n")[1]
    ?.match(/\n```ts\n(?<recipe>[\s\S]*?)\n```/u)?.groups?.recipe;
  assert.ok(code !== undefined && code.length > 0, "Missing public read key recipe");
  const dir = nodePath.join(root, "dist", ".public-key-recipe");
  mkdirSync(dir);
  try {
    const file = nodePath.join(dir, "survey-previews.mts");
    writeFileSync(
      file,
      `${code}\nexport const execute = async (paths: readonly string[],load:(key:PreviewKey)=>Effect.Effect<string, Error>)=>await Effect.runPromise(readPreviews(paths,load).pipe(Effect.timeout("3 seconds")));\n`,
    );
    for (const exact of [true, false]) {
      const compiled = spawnSync(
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
          "false",
          "--verbatimModuleSyntax",
          "--target",
          "ES2023",
          "--module",
          "NodeNext",
          "--moduleResolution",
          "NodeNext",
          file,
        ],
        { cwd: dir, encoding: "utf-8", timeout: 5000 },
      );
      assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
    }
    const result = spawnSync(
      process.execPath,
      [nodePath.join(root, "test/public-read-composite-http.mjs")],
      { cwd: dir, encoding: "utf-8", timeout: 8000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const [sample, ledger] = result.stdout
      .trim()
      .split("\n")
      .map((line) => {
        const value: unknown = JSON.parse(line);
        return value;
      });
    assert.ok(
      typeof ledger === "object" &&
        ledger !== null &&
        "requests" in ledger &&
        Array.isArray(ledger.requests),
    );
    assert.deepEqual(sample, ["Été / v1 / ga", "Été / v1 / ga", "Été / v1 / en", "Été / v2 / ga"]);
    assert.equal(ledger.requests.length, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { tsc } from "../tooling/compiler.mts";
import nodePath from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { observe } from "./preview-http.mts";

const root = fileURLToPath(new URL("../", import.meta.url));

await test("the public preload recipe keeps HTTP failure typed through a same-entry Retry", async () => {
  const readme = readFileSync(nodePath.join(root, "README.md"), "utf-8");
  const section = readme
    .split("\n## Recover after a failed public preload\n")[1]
    ?.split("\n## ")[0];
  const recipe = section?.match(/\n```ts\n(?<recipe>[\s\S]*?)\n```/u)?.groups?.recipe;
  assert.ok(recipe !== undefined && recipe.length > 0, "Missing public preload recovery recipe");
  const wrapped = recipe
    .replace("Effect, Option", "Effect, Exit, Option")
    .replace(
      "makePublicRead(lookup,",
      "makePublicRead((edition: number) => Effect.exit(lookup(edition)),",
    )
    .replace(
      "cache.read(edition)",
      "cache.read(edition).pipe(Effect.flatMap(exit => Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause)))",
    )
    .replace(
      "Option.isSome(yield* cache.readCached(edition))",
      "Option.getOrNull(Option.map(yield* cache.readCached(edition), exit => exit._tag))",
    );
  assert.ok(
    wrapped.includes("Effect.exit(lookup(edition))") && wrapped.includes("Exit.isSuccess(exit)"),
  );

  const dir = nodePath.join(root, "dist", ".preload-recovery");
  mkdirSync(dir);
  try {
    const files = [
      ["preview-recovery.mts", recipe],
      ["wrapped-exit.mts", wrapped],
    ].map(([name, code]) => {
      const file = nodePath.join(dir, name);
      writeFileSync(
        file,
        `${code}\nexport const execute = async (...args:Parameters<typeof recoverPreview>)=>await Effect.runPromise(recoverPreview(...args));\n`,
      );
      return file;
    });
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
          ...files,
        ],
        { cwd: dir, encoding: "utf-8", timeout: 5000 },
      );
      assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
    }
    const primary = await observe(
      await import("../dist/.preload-recovery/preview-recovery.mts"),
      1,
      [503, 503, 200],
    );
    const holdout = await observe(
      await import("../dist/.preload-recovery/preview-recovery.mts"),
      7,
      [503, 200],
    );
    const negative = await observe(
      await import("../dist/.preload-recovery/wrapped-exit.mts"),
      1,
      [503, 200],
    );
    console.log(JSON.stringify({ primary, holdout, negative }));

    const warm = { cached: false, guards: [], sameVisit: true };
    assert.deepEqual(primary, {
      result: {
        warm,
        first: "Failed",
        issue: "Unavailable",
        receipt: "Ready",
        last: "Ready",
        value: "Preview 1",
        retained: true,
        guards: [1, 1],
        sameEntry: true,
      },
      requests: [
        { edition: 1, status: 503 },
        { edition: 1, status: 503 },
        { edition: 1, status: 200 },
      ],
    });
    assert.deepEqual(holdout, {
      result: {
        warm,
        first: "Ready",
        issue: null,
        receipt: null,
        last: "Ready",
        value: "Preview 7",
        retained: true,
        guards: [7],
        sameEntry: true,
      },
      requests: [
        { edition: 7, status: 503 },
        { edition: 7, status: 200 },
      ],
    });
    assert.deepEqual(negative, {
      result: {
        warm: { ...warm, cached: "Failure" },
        first: "Failed",
        issue: "Unavailable",
        receipt: "Failed",
        last: "Failed",
        value: null,
        retained: true,
        guards: [1, 1],
        sameEntry: true,
      },
      requests: [{ edition: 1, status: 503 }],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

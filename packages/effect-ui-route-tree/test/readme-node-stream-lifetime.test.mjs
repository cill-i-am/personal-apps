import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import nodePath from "node:path";
import { checkRecipe } from "./report-server.mts";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fromRecipe, aliveAtFirst, observeStreamLifetime } from "./node-stream-lifetime-case.mts";

const root = fileURLToPath(new URL("../", import.meta.url));

await test("the Node streaming recipe owns a lazy body through disconnect, EOF and producer failure", async () => {
  const readme = readFileSync(nodePath.join(root, "README.md"), "utf-8");
  const section = readme
    .split("\n### Send a lazy route body through Node HTTP\n")[1]
    ?.split("\n### ")[0];
  const recipe = section?.match(/\n```ts\n(?<recipe>[\s\S]*?)\n```/u)?.groups?.recipe;
  assert.ok(recipe !== undefined && recipe.length > 0, "Missing Node streaming recipe");
  const premature = recipe
    .replace(
      "Stream.unwrap(\n      Effect.gen(function* () {",
      "Stream.unwrap(Effect.scoped(Effect.gen(function* () {",
    )
    .replace("return handle.body;\n      }),", "return handle.body;\n      }),)");
  assert.notEqual(
    premature,
    recipe,
    "The control must close acquisition before streaming the body",
  );

  const dir = nodePath.join(root, "dist", ".node-stream-lifetime");
  mkdirSync(dir);
  try {
    const correctPath = nodePath.join(dir, "streamed-reports.mts");
    const prematurePath = nodePath.join(dir, "early-scope.mts");
    writeFileSync(correctPath, `${recipe}\n`);
    writeFileSync(prematurePath, `${premature}\n`);
    checkRecipe(dir, correctPath, prematurePath);

    const correct = fromRecipe(await import("../dist/.node-stream-lifetime/streamed-reports.mts"));
    const wrong = fromRecipe(await import("../dist/.node-stream-lifetime/early-scope.mts"));
    const primary = await observeStreamLifetime(correct, "disconnect");
    const holdout = await observeStreamLifetime(correct, "producer-failure");
    const negative = await observeStreamLifetime(wrong, "early-scope");
    console.log(JSON.stringify({ primary, holdout, negative }));

    aliveAtFirst(primary, ["A", "B"]);
    assert.deepEqual(primary.exits, [
      ["A", "Interrupted"],
      ["B", "Success"],
    ]);
    assert.deepEqual(primary.borrowed, ["live:B"]);
    aliveAtFirst(holdout, ["C"]);
    assert.deepEqual(holdout.exits, [["C", "Failed"]]);
    assert.deepEqual(holdout.borrowed, ["live:C"]);
    assert.throws(() => {
      aliveAtFirst(negative, ["D"]);
    }, /LAZY_REPORT_RELEASED_BEFORE_BODY_FINISHED/u);
    assert.deepEqual(negative.exits, [["D", "Failed"]]);
    assert.deepEqual(negative.borrowed, ["closed:D"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

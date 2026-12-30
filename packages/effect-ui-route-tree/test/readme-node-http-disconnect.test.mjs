import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import nodePath from "node:path";
import { checkRecipe } from "./report-server.mts";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fromRecipe, assertRetirement, observeDisconnect } from "./node-http-disconnect-case.mts";

const root = fileURLToPath(new URL("../", import.meta.url));

await test("the Node HTTP recipe retires only the disconnected request", async () => {
  const readme = readFileSync(nodePath.join(root, "README.md"), "utf-8");
  const section = readme
    .split("\n### Close a Node request scope on client disconnect\n")[1]
    ?.split("\n## ")[0];
  const recipe = section?.match(/\n```ts\n(?<recipe>[\s\S]*?)\n```/u)?.groups?.recipe;
  assert.ok(recipe !== undefined && recipe.length > 0, "Missing Node HTTP disconnect recipe");
  const unwired = recipe.replace("render, { signal: disconnect.signal }", "render");
  assert.notEqual(unwired, recipe, "The control must remove the signal from the Effect runtime");

  const dir = nodePath.join(root, "dist", ".node-http-disconnect");
  mkdirSync(dir);
  try {
    const correctPath = nodePath.join(dir, "reports.mts");
    const unwiredPath = nodePath.join(dir, "unwired.mts");
    writeFileSync(correctPath, `${recipe}\n`);
    writeFileSync(unwiredPath, `${unwired}\n`);
    checkRecipe(dir, correctPath, unwiredPath);

    const correct = fromRecipe(await import("../dist/.node-http-disconnect/reports.mts"));
    const wrong = fromRecipe(await import("../dist/.node-http-disconnect/unwired.mts"));
    const primary = await observeDisconnect(correct, "render", true);
    const holdout = await observeDisconnect(correct, "acquire", true);
    const negative = await observeDisconnect(wrong, "render", false);
    console.log(JSON.stringify({ primary, holdout, negative }));

    assertRetirement(primary);
    assertRetirement(holdout);
    assert.throws(() => {
      assertRetirement(negative);
    }, /DISCONNECTED_REPORT_SCOPE_STILL_LIVE/u);
    assert.deepEqual(primary.liveAtDisconnect, ["B"]);
    assert.deepEqual(holdout.liveAtDisconnect, ["D"]);
    assert.deepEqual(negative.liveAtDisconnect, ["A", "B"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

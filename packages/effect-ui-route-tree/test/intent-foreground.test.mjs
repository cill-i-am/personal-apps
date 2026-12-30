import test from "node:test";
import { listenPublicIntent } from "effect-ui-route-tree/intent";
import { catalog, archive, retirement } from "./intent-foreground-case.mts";

await test("a slow completed catalog preview's eviction cannot delay native navigation to a different record", async () => {
  await catalog((target, warm, options) => listenPublicIntent(target, warm, options));
});
await test("a warm archive with decoded search should start the current edition without waiting for obsolete locale cleanup", async () => {
  await archive((target, warm, options) => listenPublicIntent(target, warm, options));
});
await test("negative: a foreground cache join must survive retirement of its speculative link, while other pending link work cancels", async () => {
  await retirement((target, warm, options) => listenPublicIntent(target, warm, options));
});

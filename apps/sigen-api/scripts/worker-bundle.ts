import { WorkerBundle } from "@alchemy.run/cloudflare/Workers/Sources/Rolldown";
import { NodeServices } from "@effect/platform-node";
import { Context, Effect } from "effect";

export const bundleWorker = (outputDir?: string) =>
  Effect.gen(function* bundleSigen() {
    const bundler = yield* WorkerBundle;
    return yield* bundler.build({
      compatibility: { date: "2026-10-19", flags: ["nodejs_compat"] },
      entry: {
        exports: {
          SigenAccountObject: {
            constructor: Effect.succeed(Effect.succeed({})),
            kind: "durableObject",
            services: Context.empty(),
          },
        },
        kind: "effect",
      },
      extraOptions: outputDir === undefined ? {} : { output: { dir: outputDir } },
      id: "SigenRuntimeCheck",
      main: new URL("../src/worker.ts", import.meta.url).href,
      stack: { name: "SigenApi", stage: "prod" },
    });
  }).pipe(Effect.provide(NodeServices.layer));

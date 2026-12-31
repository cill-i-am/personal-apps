import { randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import paths from "node:path";

import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";

export const priorMarker = '"house-synthetic-prior";';

export const bundleWorker = async function bundleWorker(
  variant: "current" | "synthetic-prior" = "current",
) {
  const bundle = await build({
    entryPoints: ["server/worker.ts"],
    write: false,
    metafile: true,
    bundle: true,
    format: "esm",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["browser", "module", "main"],
    platform: "neutral",
    external: ["node:*", "cloudflare:*"],
    target: "es2023",
    minify: true,
    ...(variant === "synthetic-prior" ? { banner: { js: priorMarker }, keepNames: true } : {}),
  });
  const [output] = bundle.outputFiles;
  if (output === undefined || bundle.outputFiles.length !== 1) {
    throw new Error("Expected exactly one local Worker bundle.");
  }
  const [metadata] = Object.values(bundle.metafile.outputs);
  if (metadata?.entryPoint !== "server/worker.ts" || !metadata.exports.includes("default")) {
    throw new Error("Missing Worker entry point or default export.");
  }
  return output.text;
};

/** Null represents an unpopulated auth binding during offline inspection. */
export const workerConfig = function workerConfig<T extends string | null>(
  moduleText: string,
  port: number,
  stage: "local" | "staging",
  secret: T,
  assets?: string,
  revision: string = stage,
) {
  const origin = stage === "local" ? `http://localhost:${port}` : "https://house.example.test";
  return {
    name: "house",
    compatibilityDate: "2026-12-17",
    compatibilityFlags: Array.of("nodejs_compat"),
    manifest: {
      mainModule: "worker.mjs",
      modules: { "worker.mjs": { type: "esm", contents: moduleText } },
    },
    env: {
      APP_ORIGIN: { type: "text", value: origin },
      HOUSE_STAGE: { type: "text", value: stage },
      HOUSE_REVISION: { type: "text", value: revision },
      BETTER_AUTH_SECRET: { type: "text", value: secret },
      DB: { type: "d1", id: "DB" },
      FILES: { type: "r2", name: "FILES" },
      ...(assets !== undefined && assets !== null && assets !== ""
        ? { ASSETS: { type: "assets" as const } }
        : {}),
    },
    ...(assets !== undefined && assets !== null && assets !== ""
      ? {
          assets: {
            directory: paths.resolve(assets),
            hasUserWorker: true,
            runWorkerFirst: Array.of("/api", "/api/*"),
          },
        }
      : {}),
  } as const;
};

/** A loopback-only Worker. No provider, persistent state or external requests. */
export const localWorker = async function localWorker(
  port: number,
  assets?: string,
  stage: "local" | "staging" = "local",
) {
  const config = workerConfig(
    await bundleWorker(),
    port,
    stage,
    randomBytes(48).toString("base64url"),
    assets,
  );
  const origin = config.env.APP_ORIGIN.value;
  const worker = new Miniflare({
    host: "127.0.0.1",
    port,
    cf: false,
    telemetry: { enabled: false },
    enableDevRegistry: false,
    logRequests: false,
    workers: [
      {
        config,
        dev: {
          outboundService: { type: "fetcher", handler: () => new Response(null, { status: 403 }) },
        },
      },
    ],
  });
  try {
    const db = await worker.getD1Database("DB");
    const names = await readdir("migrations");
    const migrations = names.filter((name) => name.endsWith(".sql")).toSorted();
    const sql = await Promise.all(
      migrations.map(async (file) => await readFile(paths.resolve("migrations", file), "utf-8")),
    );
    const statements = sql
      .flatMap((file) => file.split(";"))
      .map((item) => item.replaceAll(/^--.*$/gmu, "").trim())
      .filter(Boolean);
    await db.batch(statements.map((statement) => db.prepare(statement)));
    const files = await worker.getR2Bucket("FILES");
    return { worker, origin, db, files };
  } catch (error) {
    await worker.dispose();
    throw error;
  }
};

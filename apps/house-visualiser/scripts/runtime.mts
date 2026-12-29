import { randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import paths from "node:path";

import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";

/** A loopback-only Worker. No provider, persistent state or external requests. */
export const localWorker = async function localWorker(
  port: number,
  assets?: string,
  stage: "local" | "staging" = "local",
) {
  const origin = stage === "local" ? `http://localhost:${port}` : "https://house.example.test";
  const bundle = await build({
    entryPoints: ["server/worker.ts"],
    write: false,
    bundle: true,
    format: "esm",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["browser", "module", "main"],
    platform: "neutral",
    external: ["node:*", "cloudflare:*"],
    target: "es2023",
    minify: true,
  });
  const [output] = bundle.outputFiles;
  if (output === undefined || bundle.outputFiles.length !== 1) {
    throw new Error("Expected exactly one local Worker bundle.");
  }
  const worker = new Miniflare({
    host: "127.0.0.1",
    port,
    cf: false,
    telemetry: { enabled: false },
    enableDevRegistry: false,
    logRequests: false,
    workers: [
      {
        config: {
          name: "house",
          compatibilityDate: "2026-12-17",
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "worker.mjs",
            modules: { "worker.mjs": { type: "esm", contents: output.text } },
          },
          env: {
            APP_ORIGIN: { type: "text", value: origin },
            HOUSE_STAGE: { type: "text", value: stage },
            HOUSE_REVISION: { type: "text", value: stage },
            BETTER_AUTH_SECRET: { type: "text", value: randomBytes(48).toString("base64url") },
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
                  runWorkerFirst: ["/api", "/api/*"],
                },
              }
            : {}),
        },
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

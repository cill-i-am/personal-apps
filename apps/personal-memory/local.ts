import { readFile } from "node:fs/promises";

import { build } from "esbuild";
import { Miniflare } from "miniflare";

export const buildWorker = async () => {
  const bundle = await build({
    entryPoints: ["worker.ts"],
    bundle: true,
    format: "esm",
    write: false,
  });
  const [output] = bundle.outputFiles;
  if (!output) {
    throw new Error("Worker bundle did not produce JavaScript");
  }
  return output.text;
};

export const start = async (persist = false, script?: string) => {
  const mf = new Miniflare({
    compatibilityFlags: ["url_standard"],
    host: "127.0.0.1",
    port: persist ? 8787 : 0,
    modules: true,
    script: script ?? (await buildWorker()),
    d1Databases: ["DB"],
    d1Persist: persist ? "work/d1" : false,
  });
  try {
    const db = await mf.getD1Database("DB");
    await db.exec(await readFile("migrations/0001.sql", "utf-8"));
    return mf;
  } catch (error) {
    await mf.dispose();
    throw error;
  }
};
if (import.meta.main) {
  const mf = await start(true);
  const { origin } = await mf.ready;
  console.log(`Personal Memory ready at ${origin}`);
}

import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

mkdirSync("dist", { recursive: true });
const browser = await build({
  entryPoints: ["ui/main.ts"],
  bundle: true,
  minify: true,
  write: false,
  platform: "browser",
});
const html = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><style>${readFileSync(
  "ui/style.css",
  "utf-8",
)}</style><div id=app>Waiting for parcel data…</div><script>${browser.outputFiles[0].text.replaceAll(
  "</script",
  "<\\/script",
)}</script>`;
writeFileSync("dist/resource.ts", `export const html=${JSON.stringify(html)}`);
await build({
  entryPoints: ["worker.ts"],
  bundle: true,
  platform: "neutral",
  conditions: ["workerd", "worker", "browser"],
  mainFields: ["module", "main"],
  external: ["node:*"],
  format: "esm",
  minify: true,
  outfile: "dist/worker.js",
  define: { "process.env.NODE_ENV": '"production"' },
});

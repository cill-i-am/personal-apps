import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import nodePath from "node:path";

const typescript = createRequire(import.meta.url).resolve("typescript/package.json");
const manifest: unknown = JSON.parse(readFileSync(typescript, "utf-8"));
assert.ok(typeof manifest === "object" && manifest !== null && "bin" in manifest);
const { bin } = manifest;
assert.ok(typeof bin === "object" && bin !== null && "tsc" in bin && typeof bin.tsc === "string");
export const tsc = nodePath.resolve(nodePath.dirname(typescript), bin.tsc);

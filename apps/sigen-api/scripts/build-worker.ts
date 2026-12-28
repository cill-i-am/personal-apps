import { fileURLToPath } from "node:url";

import { Effect } from "effect";

import { bundleWorker } from "./worker-bundle.js";

const destination = fileURLToPath(new URL("../dist/", import.meta.url));
const bundle = await Effect.runPromise(bundleWorker(destination));
process.stdout.write(`Bundled ${bundle.files.length} Worker files in ${destination}\n`);

import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { workspaceChanged } from "./parcel-affected.ts";

export const board = "apps/agent-board";
export const boardChanged = (base: string | undefined) =>
  workspaceChanged(base, "@personal/agent-board...", board);
const [, entry] = process.argv;
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const output = process.env.GITHUB_OUTPUT;
  if (output === undefined || output === "") {
    throw new Error("GitHub output path required");
  }
  appendFileSync(output, `affected=${boardChanged(process.env.BASE_SHA)}\n`);
}

import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { workspaceChanged } from "./parcel-affected.ts";

export const sigen = "apps/sigen-api";
export const sigenChanged = (base: string | undefined) =>
  workspaceChanged(base, "@personal/sigen-api...", sigen);
const [, entry] = process.argv;
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const output = process.env.GITHUB_OUTPUT;
  if (output === undefined || output === "") {
    throw new Error("GitHub output path required");
  }
  appendFileSync(output, `affected=${sigenChanged(process.env.BASE_SHA)}\n`);
}

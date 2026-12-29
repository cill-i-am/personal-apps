import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { workspaceChanged } from "./parcel-affected.ts";

export const house = "apps/house-visualiser";
export const houseChanged = (base: string | undefined) =>
  workspaceChanged(base, "@personal/house-visualiser...", house);
const [, entry] = process.argv;
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const output = process.env.GITHUB_OUTPUT;
  if (output === undefined || output === "") {
    throw new Error("GitHub output path required");
  }
  appendFileSync(output, `affected=${houseChanged(process.env.BASE_SHA)}\n`);
}

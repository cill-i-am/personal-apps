import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const parcel = "apps/parcel-tracker";
export const workspacePaths = (selection: string) => {
  const result: unknown = JSON.parse(
    execFileSync("pnpm", ["--filter", selection, "list", "--depth", "-1", "--json"], {
      encoding: "utf-8",
    }),
  );
  if (!Array.isArray(result)) {
    throw new TypeError("Missing workspace list");
  }
  return result.map((unit: unknown) => {
    if (
      typeof unit !== "object" ||
      unit === null ||
      !("path" in unit) ||
      typeof unit.path !== "string"
    ) {
      throw new TypeError("Invalid workspace entry");
    }
    return path.relative(process.cwd(), unit.path).split(path.sep).join("/");
  });
};
export const affectsWorkspace = (files: string[], units: string[], app: string) => {
  if (!units.includes(app)) {
    throw new Error(`Missing ${app} workspace`);
  }
  return files.some(
    (file) =>
      !/^(?:apps|packages|fixtures)\//u.test(file) ||
      units.some((unit) => file === unit || file.startsWith(`${unit}/`)),
  );
};
export const affectsParcel = (files: string[], units: string[]) =>
  affectsWorkspace(files, units, parcel);
export const workspaceChanged = (base: string | undefined, selection: string, app: string) => {
  if (base === undefined || !/^[a-f0-9]{40}$/u.test(base) || /^0+$/u.test(base)) {
    return true;
  }
  const files = execFileSync(
    "git",
    ["diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"],
    { encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 },
  )
    .split("\0")
    .filter(Boolean);
  return affectsWorkspace(files, workspacePaths(selection), app);
};
export const parcelChanged = (base: string | undefined) =>
  workspaceChanged(base, "@personal/parcel-tracker...", parcel);
const [, entry] = process.argv;
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const output = process.env.GITHUB_OUTPUT;
  if (output === undefined || output === "") {
    throw new Error("GitHub output path required");
  }
  appendFileSync(output, `affected=${parcelChanged(process.env.BASE_SHA)}\n`);
}

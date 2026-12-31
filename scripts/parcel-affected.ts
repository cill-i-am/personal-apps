import { affectsWorkspace, workspaceChanged, writeAffected } from "./workspace-affected.ts";

const parcel = "apps/parcel-tracker";
export const affectsParcel = (files: string[], units: string[]) =>
  affectsWorkspace(files, units, parcel);
export const parcelChanged = (base: string | undefined) =>
  workspaceChanged(base, "@personal/parcel-tracker...", parcel);
writeAffected(import.meta.url, parcelChanged);

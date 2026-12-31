import { workspaceChanged, writeAffected } from "./workspace-affected.ts";

export const house = "apps/house-visualiser";
export const houseChanged = (base: string | undefined) =>
  workspaceChanged(base, "@personal/house-visualiser...", house);
writeAffected(import.meta.url, houseChanged);

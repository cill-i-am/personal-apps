import { workspaceChanged, writeAffected } from "./workspace-affected.ts";

export const sigen = "apps/sigen-api";
export const sigenChanged = (base: string | undefined) =>
  workspaceChanged(base, "@personal/sigen-api...", sigen);
writeAffected(import.meta.url, sigenChanged);

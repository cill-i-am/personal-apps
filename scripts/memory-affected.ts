import { workspaceChanged, writeAffected } from "./workspace-affected.ts";

export const memory = "apps/personal-memory";
export const memoryChanged = (base: string | undefined) =>
  workspaceChanged(base, "@personal/personal-memory...", memory);
writeAffected(import.meta.url, memoryChanged);

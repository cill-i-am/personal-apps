import { workspaceChanged, writeAffected } from "./workspace-affected.ts";

export const board = "apps/agent-board";
export const boardChanged = (base: string | undefined) =>
  workspaceChanged(base, "@personal/agent-board...", board);
writeAffected(import.meta.url, boardChanged);

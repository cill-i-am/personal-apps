import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";
import landmines from "ultracite/oxlint/landmines";

export default defineConfig({
  extends: [core, landmines],
  jsPlugins: [...landmines.jsPlugins],
  ignorePatterns: [...core.ignorePatterns, ".cache/**"],
});

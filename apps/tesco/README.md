# Tesco MCP Worker

This source-only migration covers the Worker, session Durable Object and local tests. It leaves the current deployment and its clients in place.

Run these commands from the repository root.

```sh
pnpm --filter @meal-planner/tesco check
pnpm --filter @meal-planner/tesco test
pnpm --filter @meal-planner/tesco test:runtime
```

The runtime check starts a local Worker with synthetic credentials and intercepted upstream requests. It exercises authentication, discovery and session renewal. Workspace verification includes the unit tests and runtime check.

The Executor approval broker and operator enrollment utility remain in the donor repository. Shopping operations require the existing client approval controls. Do not connect an unrestricted caller, replace the existing publisher or create another session namespace. A future cutover requires verified ownership of the existing TescoMcp production stack and rollback evidence.

## Provenance

The repository owner authorized migration of first-party source from [meal-planner at 42960fb](https://github.com/cill-i-am/meal-planner/tree/42960fb34a996565dfe1d207063909e6fb0c47df/apps/tesco). The Worker uses the shared native HTTP bridge and workspace Effect and test tooling. The GraphQL parser is pinned to the compatible 16.x line. Third-party packages retain their own licenses. This migration grants no additional license.

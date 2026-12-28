# Personal apps

A pnpm workspace for personal applications and their internal shared packages. App-specific domain behavior stays with the application. Shared code must have a concrete second consumer and a tested compatibility contract.

## Current local proof

`@personal-apps/native-http` explores transporting native HTTP responses across an Effect HTTP boundary without losing streaming data or a Workers WebSocket upgrade. The proof covers native responses within the same runtime; cross-realm transport compatibility is not claimed. Two **synthetic** fixtures exercise independent API-style and MCP-style consumers. They are not migrated applications and contain no application data or credentials. Source review and rights clearance for any later migration are separate from this local proof.

## Verify

Use Node 24.15+ and pnpm 12.31, then run `pnpm install --frozen-lockfile` and `pnpm verify`. All tests use synthetic inputs with a local Workers runtime and run offline once dependencies are installed. No deployment, account sign-in, or private data is required. The boundary check covers static imports, re-exports and literal dynamic imports between workspace units and rejects cycles in known workspace package imports and dependencies; it is not a runtime sandbox.

## Continuous verification

The verification-only GitHub workflow is configured for hosted Linux on main pushes and pull requests, with exact Node/pnpm versions, a frozen lockfile, and read-only repository access. Checkout does not persist the ephemeral GitHub token. The workflow does not use user secrets or deployment credentials, deploy, or upload artifacts.

See [source and notice policy](PROVENANCE.md) before bringing code into this workspace.

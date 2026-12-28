# Development

Keep domain ownership inside apps. Shared packages must have a concrete second consumer and a stable, behavior-tested interface. Use package exports across workspace boundaries rather than relative paths; packages may not import app code and apps may not import each other. Package dependency graphs must remain acyclic.

Use pinned dependencies, strict TypeScript, TSRS no-emit checks, type-aware Oxlint/Ultracite with supported Landmines, Oxfmt, and focused behavior tests. Run `pnpm verify` before proposing a change. Prove negative paths, report real blockers, and do not weaken checks for a green result.

Treat every new source migration as a rights and privacy review. Keep credentials, private audit notes, live data, and donor history outside the public tree. Do not deploy or publish a local proof implicitly. Follow `PROVENANCE.md` for copied source; verification CI must run on GitHub-hosted runners without deployment credentials.

# Parcel release boundary

This workspace only verifies. The existing standalone repository remains the sole release owner. No workflow here enrolls credentials or runs a deployment. The local release tests use an injected transport and in-memory SQLite.

Run `pnpm verify` from the repository root. CI checks the full foundation on every change. A change to Parcel, its transitive workspace dependencies, or shared root inputs also runs its isolated Node tests, local Worker, browser, and passkey checks. The Node test runner owns the two Parcel test globs excluded from Vitest.

The app's `release:preview` entry point is reserved for a separately approved handoff. It runs Alchemy in the app working directory. The standalone main push guard must reject this workspace. The release runner requires the trusted tested Worker SHA-256 in `TESTED_WORKER_SHA256` and the same Git HEAD as the event. It preserves the existing Worker, D1 identity, canonical origin, secret binding and three-hour schedule. No resource is adopted. A later handoff requires deactivating the previous writer, checking current state and the remote main head, and separately authorizing the single protected release environment. Serialize releases by app and stage.

The first cutover is schema-neutral. The release adapter permits only the pinned metadata query against the existing unjournaled D1 schema. Partial, unknown or pending versions stop before Worker upload. The isolated prefix migration tests exercise the original upgrade mechanism locally. They do not authorize DDL. A Worker rollback does not revert database changes. After upload the adapter checks the revision, cron, single active version and unauthenticated MCP rejection. There is no production or live mailbox stage.

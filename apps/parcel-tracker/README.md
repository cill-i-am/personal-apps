# Parcel Tracker

Synthetic Cloudflare Worker preview for inbound parcels and outbound refunds. Better Auth secures MCP at /mcp with PKCE, workspace membership and scoped access. The Effect UI resource and text tools use the same D1 ledger. Signup and dynamic registration are disabled.

Use the pinned Node and pnpm versions. From the workspace root run `pnpm install --frozen-lockfile` and `pnpm verify`. For Parcel alone run `pnpm --filter @personal/parcel-tracker verify`. The smoke test provisions temporary local identities and runs a Chromium host against Miniflare. The legacy apps harness is for regression tests only. All mailbox and tracking examples use fixtures. The three-hour scheduled handler uses a separate synthetic ledger and cannot access Gmail.

Release execution remains with the standalone repository. See [the release boundary](ci/README.md). Never commit account configuration or credentials.

## Direct preview

Open the Worker root in a browser with a passkey or the existing recovery login. A fresh signed-in member can add a passkey. For passwordless enrollment the /pair page shows a public device identifier. Approval by a trusted operator is required for the pre-provisioned reader only. The server checks the matching private cookie, one-time approval and ten-minute expiry. No enrollment route creates users. The preview uses the canonical HTTPS host as the WebAuthn RP ID.

The Mail demo reads a separate synthetic ledger. Its three-hour reconciliation uses a closed in-memory Gmail fixture transport with no network calls. Review items and candidate tests do not authorize carrier integrations. The example adapter stays inactive. The personal sample ledger and MCP client are unchanged.

`pnpm verify` includes the isolated browser test for passwordless enrollment, recovery, WebAuthn rejection paths and synthetic cron replay. After building, you can optionally run it on its own with `node phone.mjs`. The first handoff requires the complete pinned D1 schema. Never commit credentials, live data or deployment configuration.

### Passkey origin and migration

The preview uses its exact HTTPS Worker hostname as the relying party. Its credentials are preview-only. A permanent hostname has not been designated. Before production onboarding choose a stable controlled HTTPS hostname and use that same origin for login, registration, MCP resource and OAuth issuer base. Never widen the relying party to a shared parent domain. A hostname change requires fresh registration on the new origin. Keep verified recovery until the same member signs back in there and sees the same ledger. The test uses a virtual authenticator and a pre-existing synthetic owner. No physical-device enrollment is automated.

## Source

Owner-authorized first-party migration from [Parcel Tracker at c9b2435](https://github.com/cill-i-am/parcel-tracker/tree/c9b243579abc523a711a47da73b149d7b023446f). The workspace integrates the original app and UI under one private package, with stricter schemas, synthetic test harnesses and schema-neutral release checks. The Executor `apps` package is referenced as a pinned development dependency for standalone compatibility tests. No vendor implementation or deployable bundle is included.

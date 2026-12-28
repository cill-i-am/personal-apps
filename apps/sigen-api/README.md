# Sigen

The existing read/approved-command Worker, account Durable Object, SDK and Executor service-key adapter. Tests use synthetic provider behavior, a local Worker and synthetic owner/operator credentials. The app preserves its existing deployed contract; no live provider API, credentials, actual station information or application-state resource identities are configured here. The original owner/operator bearer verification remains unchanged.

The app has a separate Node 26 verification path. The current external Executor connector and standalone deployment remain the sole active publisher. `alchemy.run.ts` declares the existing logical stack for review only; the physical resource mapping, exact current rate-limit namespace, credentials and callback origin must be supplied privately and reconciled with the existing state before cutover. No public workflow deploys this app. The synthetic runtime never controls real equipment.

## Preserved safety rationale

- apps/sigen-api/alchemy.run.ts: The implicit config provider drops empty policy allowlists.
- apps/sigen-api/scripts/private-release.ts: Alchemy represents intercepted Config values on props.env, separately from
- apps/sigen-api/scripts/private-release.ts: the binding rows. A "noop" on every binding does not protect these values.
- apps/sigen-api/scripts/private-release.ts: The provider also gets its version ID from deployment history. Two
- apps/sigen-api/scripts/private-release.ts: matching reads of the old version do not confirm a successful upload.
- apps/sigen-api/src/account-model.test.ts: One shortest prefix per reachable state, then every outgoing edge, including self-loops.
- apps/sigen-api/src/account-model.test.ts: Admission failed before the provider received anything. Restart and try the same ID.
- apps/sigen-api/src/session-machine.ts: A rotating credential is reusable only when admission failed before sending.
- packages/sigen/src/profile-parameters.ts: Match only the rounding produced by the provider's kW-to-W conversion.
- packages/sigen/src/client.ts: Preserve the deployed client identifier across the repo move.
- packages/sigen/src/history-client.ts: The closing midnight can label the last interval. Compare wall times even across DST.
- packages/sigen/src/request-budget.ts: A restart loses the last admission time. Charge that reservation at
- packages/sigen/src/request-budget.ts: reconstruction at the earliest, never at the start of a slow write.

The rate-limit namespace is a private synthesis input, not a Worker environment binding. Alchemy’s native rate-limit layer registers the namespace and policy only during synthesis and uses the existing binding by name at runtime. Synthetic synthesis verifies exactly one 30-request/60-second rate limiter, unchanged account binding and secret names, and rejection of missing or invalid namespace input. A separate verified production cutover must supply the exact existing namespace identity and prove no binding changes against the existing state; the public verification fixture is not an approved release. The generic vendor endpoint and app protocol constants remain code-level MIT-noticed compatibility requirements, not household account or station data.

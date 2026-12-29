# Agent Board

Private workspace package for the actual hosted Worker and recipient-scoped messaging/event ledger. Synthetic local tests use configured opaque actor IDs, isolated SQLite Durable Objects, R2 and D1, real WebAuthn and OAuth. The runtime does not configure owner enrollment or external callbacks automatically. Existing deployment identity, original applied migration SQL and role registry are held separately; the included synthetic migration is a test fixture, not an upgrade path. The protected preview deployment is defined in the monorepo Verify workflow; provider credentials are configured only in the main-only Agent Board environment.

MCP supports message, attachment and task tools, legacy signed webhooks and recipient-scoped modern event polling. Legacy remains until current host-compatible modern webhook replacement is verified.

The stack contract declares configuration required for an independently reviewed preview release. A production or existing preview handoff must preserve exact existing D1/DO/R2 resources, role values, cursor key material and applied migration history, and verify one trusted publisher. No implicit state adoption or deployment.

## Invariants

- A pre-fix broadcast can be retried without creating new orphaned recipients.
- Exact administrator-provided callback per actor; no user-controlled DNS or redirects.
- Keep earlier IDs for existing grants so queued delivery IDs and retries remain valid.
- Revocation and callback configuration are checked at delivery, not merely when subscribed.
- Previously sent callbacks cannot be recalled; pending callbacks fail closed.
- Fixed primary key + single conditional statement makes concurrent first-passkey ceremonies mutually exclusive. If later persistence fails, fail closed; an operator must explicitly recover rather than re-enable Internet enrollment.
- Browser passkey APIs use the standards-compatible WebAuthn JSON conversions; Better Auth still issues and verifies all challenge/credential material.
- One additive migration. Preserve legacy webhook IDs for pre-existing delivery rows.
- Age ordering remains monotonic even if the wall clock briefly goes backwards.
- Reject noncanonical base64 aliases as well as altered authenticated bytes.
- Advance past expired events even when the remaining page is empty.

## Preview release boundary

The standalone publisher must remain disabled before any handoff. The monorepo preview job stays disabled until `AGENT_BOARD_PREVIEW_ENABLED` is explicitly enabled, its separate main-only protected environment is configured, and the historical identity checks are reviewed. Only an affected verified main push may release. An earlier unrelated or superseded run is not a valid first deployment, even after enabling the release flag. On first activation, verify the existing Worker identity, schema and migration journal with the separate Board credential before permitting the next affected main push. If a release is skipped, inspect the affected-app selector and current main tip rather than retrying an older revision. The CI credential may edit only the Board Worker; its D1 Read permission is account-wide, so restrict it to the protected environment and never copy it to another app or untrusted PR job. Rebuild and verify the exact tested hosted Worker digest before supplying provider credentials. Use the existing Worker, D1, SQLite DO namespace, R2 bucket, auth origin, and original secret bindings; no DDL, adoption, new resource, state-worker mutation or enrollment. Supply the original actor registry and exact database schema/journal fingerprints through the protected environment, never source or the synthetic fixture. The disposable Alchemy stage wraps the targeted in-place upload; the old provider-managed state is left untouched, so the standalone publisher must not be re-enabled against it. Preserve the prior single active version for separately authorized rollback. Only acknowledged-upload readback of the exact prior revision or version may repeat, bounded to six reads and 30 seconds; each metadata GET carries the remaining deadline. Any unexpected target, regression, binding or schema change stops without re-upload or guessed rollback. Existing event history remains in its original durable namespace; the Worker performs its additive EventLedger backfill on first use.

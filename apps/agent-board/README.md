# Agent Board

Private workspace package for the actual hosted Worker and recipient-scoped messaging/event ledger. Synthetic local tests use configured opaque actor IDs, isolated SQLite Durable Objects, R2 and D1, real WebAuthn and OAuth. The runtime does not configure owner enrollment or external callbacks automatically. Existing deployment identity, original applied migration SQL and role registry are held separately; the included synthetic migration is a test fixture, not an upgrade path. No deploy job or credential access is configured.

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

# Source and notices

Original workspace source and synthetic examples are not a grant of a license to third-party source. Repository visibility and package `private` flags are not copyright or access policies. The owner chooses the repository license separately.

For every proposed copied source file, establish public redistribution rights first; record its origin (repository URL, immutable commit/tag, original path), applicable license and copyright notices, and any local modifications. Preserve required license and NOTICE files alongside copied code, and do not publish source with unresolved rights. Keep raw audit or non-public provenance outside the public tree. Never disclose private source, actual personal data, secrets, or operational history as provenance.

This first synthetic slice uses dependencies through pinned package-manager references and does not vendor them. Dependency notices and licenses remain with the installed upstream packages; the lockfile identifies their versions. If any dependency code or distributable bundle is later copied or distributed, include all notices and license texts required by those artifacts before publishing. Do not remove upstream notices during extraction or packing.

## Effect UI Route Tree

The private workspace package `packages/effect-ui-route-tree` derives from [effect-ui-route-tree at 69756c29782edce989823ccbf182b85cfb5a0490](https://github.com/cill-i-am/effect-ui-route-tree/tree/69756c29782edce989823ccbf182b85cfb5a0490). The [MIT notice](packages/effect-ui-route-tree/LICENSE) is retained. The standalone project controls its own releases.

Paths are relative to that repository root. The package manifest, README, LICENSE, tsconfig, examples, src and test files retain their paths where present upstream. Local changes include workspace pins, formatting, stricter service and snapshot contracts, intent event handling and native browser tests. TypeScript test ports under test use the corresponding .mjs path upstream. Additional split files derive from the following sources.

- src/intent-events.ts from src/intent.ts
- tooling and BUILD.md from src/tooling/build.mjs and the workspace build adaptation
- test/browser-harness.mts, report-server.mts and preview-http.mts from test/browser-fixture.mjs and its consumers
- test/intent-input.mts and intent-foreground-case.mts from test/intent.test.mjs and intent-foreground.test.mjs
- test/receipt-case.mts and visit-receipt.test.mts from test/receipt.test.mjs
- test/pane-host.mts, pane-driver.mts, pane-observation.mts and pane-native.mjs from test/pane-restoration.test.mjs and the new Chrome harness

The example project configuration, test notes and scripts/router-policy are workspace additions. No compiled package or third-party implementation is included.

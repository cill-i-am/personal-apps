import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { Schema } from "effect";

const strings = Schema.Array(Schema.String);
const seed = Schema.Struct({ firstPhysical: strings, seeded: strings });
const sample = Schema.Struct({
  server: Schema.Struct({
    physical: strings,
    opened: strings,
    closed: strings,
    html: Schema.String,
    detachedOwns: Schema.Boolean,
    invalidRejected: Schema.Boolean,
  }),
  exact: Schema.Struct({
    first: Schema.Struct({ title: Schema.String }),
    firstPhysical: strings,
    seeded: strings,
    physical: strings,
    loads: strings,
    guards: strings,
    opened: strings,
    closed: strings,
  }),
  different: Schema.Struct({ firstPhysical: strings, seeded: strings, physical: strings }),
  wrongIdentity: seed,
  wrongRoute: seed,
});
const report = Schema.Struct({ primary: sample, holdout: sample });
let receipt: typeof report.Type | undefined;
const run = () => {
  if (receipt) {
    return receipt;
  }
  const path = fileURLToPath(new URL("public-dto-case.mts", import.meta.url));
  const result = spawnSync(process.execPath, [path], { encoding: "utf-8", timeout: 8000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const value: unknown = JSON.parse(result.stdout);
  assert.ok(Schema.is(report)(value));
  receipt = value;
  return receipt;
};
const verify = (result: typeof sample.Type, first: string, other: string, ownerCount: number) => {
  assert.deepEqual(result.server.physical, [first]);
  assert.equal(result.server.detachedOwns, false);
  assert.equal(result.server.invalidRejected, true);
  assert.deepEqual(result.server.opened, result.server.closed);
  assert.equal(result.exact.first.title, `Public ${first}`);
  assert.deepEqual(result.exact.firstPhysical, []);
  assert.deepEqual(result.exact.seeded, [first]);
  assert.deepEqual(result.exact.physical, [other, first]);
  assert.deepEqual(result.exact.loads, [first, other, first]);
  assert.deepEqual(result.exact.guards, result.exact.loads);
  assert.equal(result.exact.opened.length, ownerCount);
  assert.deepEqual(result.exact.opened, result.exact.closed);
  assert.deepEqual(result.different.firstPhysical, [other]);
  assert.deepEqual(result.different.seeded, []);
  assert.deepEqual(result.different.physical, [other, first, other]);
  assert.deepEqual(result.wrongIdentity, { firstPhysical: [first], seeded: [] });
  assert.deepEqual(result.wrongRoute, { firstPhysical: [first], seeded: [] });
};

await test("buffered public DTO is a one-shot read handoff, not a restored route frame", () => {
  const { primary } = run();
  verify(primary, "41:7", "42:7", 3);
  assert.match(primary.server.html, /<h1>Public 41:7<\/h1>/u);
});

await test("holdout: same archive path with a different decoded search cannot reuse the previous DTO", () => {
  const { holdout } = run();
  verify(holdout, "Été:ga:7", "Été:en:7", 1);
  assert.match(holdout.server.html, /<h1>Public Été:ga:7<\/h1>/u);
});

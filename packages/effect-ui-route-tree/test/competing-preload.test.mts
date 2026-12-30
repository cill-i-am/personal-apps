import type { Router } from "@effect/ui";
import test from "node:test";
import assert from "node:assert/strict";
import { Option } from "effect";
import { competing, project, archive } from "./preload-failure-case.mts";

const check = async <U extends Router.Routes>(
  fixture: Parameters<typeof competing<U>>[0],
  healthy: Parameters<typeof competing<U>>[1],
  owner: string,
  nextOwner: string,
  next: string,
) => {
  const result = await competing(fixture, healthy);
  const b = `${healthy.owner}:${healthy.selection}`;
  assert.deepEqual(result.before, {
    guards: [],
    failed: Option.none(),
    healthy: Option.some(b),
    seq: 0,
  });
  assert.deepEqual(result.reads, [fixture.firstKey, b, next]);
  assert.deepEqual(result.guards, [next]);
  assert.deepEqual(result.owners, [owner, nextOwner]);
  assert.deepEqual(result.retired, [owner]);
  assert.deepEqual(
    result.disposed.toSorted((left, right) => left.localeCompare(right)),
    [fixture.firstKey, b].toSorted((left, right) => left.localeCompare(right)),
  );
  assert.equal(result.next, next);
  assert.equal(result.boundary, "Ready");
};
await test("failed and healthy project previews retire independently when another owner becomes foreground", async () => {
  await check(project, { owner: "41", selection: "2" }, "41", "42", "42:1");
});
await test("holdout: competing normalized archive languages retire on shelf switch", async () => {
  await check(archive, { owner: "Été:7", selection: "ga" }, "Été:7", "Other:7", "Other:7:en");
});
await test("negative: a shared owner key retains the wrong owner across navigation", async () => {
  const result = await competing(project, { owner: "41", selection: "2" }, true);
  assert.deepEqual(result.owners, ["shared"]);
  assert.deepEqual(result.retired, []);
  assert.ok(!result.disposed.includes("41:2"));
});

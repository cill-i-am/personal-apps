import { inSequence } from "./test-sequence.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { denyNetwork, checkSource } from "./network-policy.ts";
import { adapter, detect, registry } from "./app/adapters.ts";
import { add, refresh } from "./app/domain.ts";
import { readFileSync, readdirSync } from "node:fs";

await test("invalid DPD payload and offline carriers", async (t) => {
  denyNetwork(t);
  assert.throws(() => adapter("dpd_ie").normalize({ latestScan: { code: "BAD" } }));
  const dpd = adapter("dpd_ie");
  const latestScan = { timestamp: "2026-03-03T08:30:00Z", depot: "Demo depot" };
  assert.throws(() => dpd.normalize({ latestScan: { ...latestScan, code: "BAD" } }), {
    message: "Invalid DPD scan",
  });
  assert.equal(detect("AP-DEMO-1"), "an_post");
  await inSequence(["amazon", "generic", "an_post"], async (name) => {
    await assert.rejects(adapter(name).fetchStatus("DEMO"));
  });
});
await test("adapter dispatch stays offline even when refresh catches errors", async (t) => {
  denyNetwork(t);
  await inSequence(registry.keys(), async (carrier) => {
    const parcel = add([], {
      merchant: "Demo",
      carrier,
      trackingId: carrier === "dpd_ie" ? "DPD-DEMO-1" : "DEMO",
      event: { status: "ordered", at: "2026-03-01T10:00:00Z", detail: "Demo" },
    });
    const result = await refresh(parcel);
    assert.equal(result.ok, carrier === "dpd_ie", carrier);
  });
});
await test("network confined to Gmail GET in entrypoint", () => {
  for (const file of readdirSync("app", { recursive: true, encoding: "utf-8" })) {
    if (file.endsWith(".ts")) {
      checkSource(file, readFileSync(`app/${file}`, "utf-8"));
    }
  }
});
await test("mail window state imports Data only as a type", () => {
  assert.throws(() => {
    checkSource("mail.ts", 'import { Data } from "effect";');
  }, assert.AssertionError);
});
await test("nested helpers cannot alias or import network access", () => {
  for (const source of [
    "const send = globalThis.fetch; send(url);",
    "const { fetch: send } = globalThis; send(url);",
    'import { request as send } from "undici"; send(url);',
    'const client = await import("axios"); client.get(url);',
  ]) {
    assert.throws(
      () => {
        checkSource("nested/index.ts", source);
      },
      assert.AssertionError,
      source,
    );
  }
});
await test("refund state imports TaggedEnum only as a type", () => {
  assert.throws(() => {
    checkSource("domain.ts", 'import { TaggedEnum } from "effect/Data";');
  }, assert.AssertionError);
});
await test("unrelated options cannot mask a changed mailbox request", () => {
  const options = '{ method: "GET", redirect: "error" }';
  for (const changed of [options.replace("GET", "POST"), options.replace("error", "follow")]) {
    const source = `const other = ${options}; ctx.fetch(url, ${changed});`;
    assert.throws(() => {
      checkSource("index.ts", source);
    }, assert.AssertionError);
  }
});
await test("mailbox restricted to read-only scope, single GET and fixed Gmail origin", () => {
  const entry = readFileSync("app/index.ts", "utf-8");
  const mail = readFileSync("app/mail.ts", "utf-8");
  assert.deepEqual(entry.match(/https:\/\/scope.example.invalid\/auth\/[^"]+/gu), [
    "https://scope.example.invalid/auth/gmail.readonly",
  ]);
  assert.deepEqual(mail.match(/https:\/\/[^"]+/gu), [
    "https://mail.example.invalid/gmail/v1/users/me/messages",
  ]);
});

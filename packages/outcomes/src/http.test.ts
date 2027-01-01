import { capture, localCapture } from "./capture.ts";
import { Effect } from "effect";
import { it, expect } from "vitest";
import { instrumentEffect } from "./effect.ts";
import { instrument, observeCron, rpcFailure, retain } from "./http.ts";
import type { Capture } from "./http.ts";

it("disabled handlers leave no RPC marker on a reused request", async () => {
  expect(capture).toBeUndefined();
  expect(localCapture).toBeUndefined();
  const request = new Request("https://example.invalid/mcp", { method: "POST" });
  const seen: string[] = [];
  const response = new Response();
  const handler = async () => await Promise.resolve(response);
  expect(instrument("memory", handler, localCapture)).toBe(handler);
  expect(rpcFailure(request, capture)).toBe(request);
  const observed = instrument("house", handler, (entry) => {
    seen.push(entry.outcome);
  });
  expect(await observed(request, undefined)).toBe(response);
  expect(seen).toEqual(["unclassified"]);
});

it("ignores inbound IDs and payloads, reports errors once and never repeats a request when diagnostics fail", async () => {
  const events: string[] = [];
  const record: Capture = (entry) => {
    events.push(JSON.stringify(entry));
    throw new Error("sink");
  };
  const canary = "PRIVATE-CANARY";
  const request = new Request(`https://example.invalid/${canary}`, {
    method: "POST",
    body: canary,
    headers: { authorization: canary, traceparent: canary },
  });
  let runs = 0;
  const handle = async () => {
    runs += 1;
    return await Promise.resolve(new Response(canary, { status: 403 }));
  };
  expect(instrument("memory", handle)).toBe(handle);
  const response = await instrument("house", handle, record)(request, undefined);
  expect(await response.text()).toBe(canary);
  expect(runs).toBe(1);
  const fault = new Error(canary);
  await expect(observeCron("parcel", async () => await Promise.reject(fault), record)).rejects.toBe(
    fault,
  );
  const denied = new Response(null, { status: 401 });
  expect(
    await Effect.runPromise(instrumentEffect("sigen", undefined, Effect.succeed(denied), record)),
  ).toBe(denied);
  const exit = await Effect.runPromiseExit(
    instrumentEffect("tesco", request, Effect.fail(fault), record),
  );
  expect(exit._tag).toBe("Failure");
  expect(events).toHaveLength(4);
  expect(events[0]).toContain('"outcome":"denied"');
  expect(events[1]).toContain('"hop":"cron"');
  expect(events[2]).toContain('"method":"other"');
  expect(events[3]).toContain('"outcome":"failed"');
  expect(events.join("")).not.toContain(canary);
});

it("keeps RPC failures and unknown POST outcomes even when HTTP succeeds and the asynchronous sink rejects", async () => {
  const seen: string[] = [];
  const record: Capture = async (entry) => {
    seen.push(entry.outcome);
    await Promise.reject(new Error("offline"));
  };
  const request = new Request("https://example.invalid/mcp", { method: "POST" });
  const response = Response.json({ error: { code: 42 } });
  const handler = instrument(
    "board",
    async () => await Promise.resolve(rpcFailure(response, record)),
    record,
  );
  expect(await handler(request, undefined)).toBe(response);
  const task = instrumentEffect("tesco", request, Effect.succeed(response), record);
  rpcFailure(request, record);
  expect(await Effect.runPromise(task)).toBe(response);
  expect(await Effect.runPromise(task)).toBe(response);
  expect(seen).toEqual(["rpc_failed", "rpc_failed", "unclassified"]);
  expect(retain("served", 999, "1")).toBe(false);
  expect(retain("served", 999, "0")).toBe(true);
  expect(retain("served", 1000, "1")).toBe(true);
  expect(retain("rpc_failed", 0, "1")).toBe(true);
});

it("retained outcomes overstate failures and slow GETs without independent denominators", () => {
  const sample = Array.from("0123456789abcdef", (id) => retain("served", 5, id));
  const retained = sample.filter(Boolean).length;
  expect(retained).toBe(1);
  expect(retain("served", 1000, "f")).toBe(true);
  expect(retain("failed", 5, "f")).toBe(true);
  expect(1 / (retained + 2)).toBeGreaterThan(1 / (sample.length + 2));
  expect(retain("unclassified", 1, "f")).toBe(true);
});

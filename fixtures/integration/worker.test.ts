import { fileURLToPath } from "node:url";
import { handleApiProbe } from "@personal-apps/api-probe";
import { handleMcpProbe } from "@personal-apps/mcp-probe";
import { bridgeHttpResponse } from "@personal-apps/native-http";
import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const consumers = [
  {
    name: "api",
    handle: (response: Response) =>
      handleApiProbe(async () => {
        const delegated = await Promise.resolve(response);
        return delegated;
      }),
  },
  { name: "mcp", handle: handleMcpProbe },
];

for (const consumer of consumers) {
  describe(`${consumer.name} synthetic consumer`, () => {
    it("forwards a response with immutable native headers without buffering the body", async () => {
      const original = await fetch("data:text/event-stream,data%3A%20synthetic%0A%0A");
      expect(() => {
        original.headers.set("x-mutated", "true");
      }).toThrow(TypeError);
      const effectResponse = await Effect.runPromise(consumer.handle(original));
      expect(original.bodyUsed).toBe(false);
      expect(effectResponse.status).toBe(200);
      const forward = HttpServerResponse.toWeb(effectResponse);
      expect(forward.headers.get("content-type")).toBe("text/event-stream");
      expect(forward.headers.get("x-mutated")).toBeNull();
      expect(await forward.text()).toBe("data: synthetic\n\n");
      expect(original.bodyUsed).toBe(true);
    });

    it("keeps status, custom headers and distinct cookies on an ordinary response", async () => {
      const headers = new Headers({ "content-type": "application/json", "x-synthetic": "yes" });
      headers.append("set-cookie", "first=1; Path=/");
      headers.append("set-cookie", "second=2; Path=/");
      const original = new Response('{"synthetic":true}', { status: 202, headers });
      const converted = await Effect.runPromise(consumer.handle(original));
      const forwarded = HttpServerResponse.toWeb(converted);
      expect(forwarded.status).toBe(202);
      expect(forwarded.headers.get("x-synthetic")).toBe("yes");
      expect(forwarded.headers.getSetCookie()).toEqual(["first=1; Path=/", "second=2; Path=/"]);
      expect(await forwarded.json()).toEqual({ synthetic: true });
    });
  });
}

it("does not consume an ordinary streaming body before the forwarding reader requests it", async () => {
  let captured = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        captured = true;
        controller.enqueue(new TextEncoder().encode("stream"));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const original = new Response(stream, { headers: { "content-type": "text/plain" } });
  const native = bridgeHttpResponse(original);
  expect(captured).toBe(false);
  expect(original.bodyUsed).toBe(false);
  expect(await HttpServerResponse.toWeb(native).text()).toBe("stream");
  expect(captured).toBe(true);
});

it("forwards a native error status and opaque non-JSON body without interpreting it", async () => {
  const original = new Response("synthetic unavailable", {
    status: 503,
    headers: { "content-type": "application/json", "retry-after": "15" },
  });
  const forwarded = HttpServerResponse.toWeb(bridgeHttpResponse(original));
  expect(forwarded.status).toBe(503);
  expect(forwarded.headers.get("content-type")).toBe("application/json");
  expect(forwarded.headers.get("retry-after")).toBe("15");
  expect(await forwarded.text()).toBe("synthetic unavailable");
});

it("rejects a malformed ordinary response passed from untyped JavaScript", () => {
  expect(() => {
    Reflect.apply(bridgeHttpResponse, undefined, [{ status: 200 }]);
  }).toThrow(TypeError);
});

it("cancels the original stream after a forwarding reader disconnects", async () => {
  let pulls = 0;
  const cancelled = Promise.withResolvers<boolean>();
  const original = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new TextEncoder().encode("first"));
        },
        cancel() {
          cancelled.resolve(true);
        },
      },
      { highWaterMark: 0 },
    ),
  );
  const forwarded = HttpServerResponse.toWeb(bridgeHttpResponse(original));
  if (forwarded.body === null) {
    throw new Error("Expected forwarded body");
  }
  const reader = forwarded.body.getReader();
  try {
    const chunk = await reader.read();
    expect(chunk.done).toBe(false);
    expect(new TextDecoder().decode(chunk.value)).toBe("first");
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  expect(await cancelled.promise).toBe(true);
  expect(pulls).toBe(1);
  expect(original.bodyUsed).toBe(true);
});

describe("actual local Workers runtime", () => {
  let runtime: Miniflare | undefined;
  beforeAll(async () => {
    const bundled = await build({
      entryPoints: [fileURLToPath(new URL("worker.ts", import.meta.url))],
      bundle: true,
      platform: "neutral",
      format: "esm",
      write: false,
      conditions: ["workerd", "worker", "browser"],
    });
    const script = bundled.outputFiles[0]?.text;
    if (script === undefined) {
      throw new Error("Worker bundle produced no source");
    }
    runtime = new Miniflare({ modules: true, script, compatibilityDate: "2026-07-30" });
    await runtime.ready;
  });
  afterAll(async () => {
    await runtime?.dispose();
  });
  it.each(consumers)("forwards SSE from the $name worker route", async ({ name }) => {
    if (runtime === undefined) {
      throw new Error("Worker was not started");
    }
    const result = await runtime.dispatchFetch(`http://local.invalid/${name}`);
    expect(result.status).toBe(200);
    expect(result.headers.get("content-type")).toBe("text/event-stream");
    expect(result.headers.get("x-probe")).toBe(`/${name}`);
    expect(await result.text()).toBe("data: synthetic\n\n");
  });
  it.each(consumers)(
    "keeps the original upgrade and carries a real WebSocket message through $name",
    async ({ name }) => {
      if (runtime === undefined) {
        throw new Error("Worker was not started");
      }
      const upgraded = await runtime.dispatchFetch(`http://local.invalid/${name}`, {
        headers: { upgrade: "websocket" },
      });
      expect(upgraded.status).toBe(101);
      const socket = upgraded.webSocket;
      if (socket === null) {
        throw new Error("WebSocket upgrade was lost");
      }
      socket.accept();
      try {
        const echoed = Promise.withResolvers<unknown>();
        socket.addEventListener(
          "message",
          (event) => {
            echoed.resolve(event.data);
          },
          { once: true },
        );
        socket.send("synthetic");
        expect(await echoed.promise).toBe("reply:synthetic");
      } finally {
        socket.close();
      }
    },
  );
});

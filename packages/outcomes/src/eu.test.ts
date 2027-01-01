import { expect, it } from "vitest";
import { capturePreview } from "./eu.ts";
import { instrument } from "./http.ts";

const local = () => {
  const calls: Request[] = [];
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p);
    },
  };
  const send = async (request: Request) => {
    calls.push(request);
    return await Promise.resolve(new Response(null, { status: 503 }));
  };
  return { calls, pending, ctx, send };
};
const http = {
  version: 1,
  app: "board",
  operation: "PRIVATE",
  hop: "http",
  status: 401,
  durationMs: 42,
  attempt: 1,
  method: "POST",
  outcome: "denied",
} as const;
const key = "LOCAL-FAKE";
it("sends only the projected operational fields to the fixed EU endpoint with an independent UUID", async () => {
  const { ctx, calls, pending, send } = local();
  const capture = capturePreview("board", key, ctx, send);
  const extra = {
    ...http,
    url: "PRIVATE",
    headers: "PRIVATE",
    windowId: "PRIVATE",
    body: "PRIVATE",
  };
  await capture?.(extra);
  await capture?.(extra);
  await capture?.({ ...extra });
  await Promise.all(pending);
  expect(calls).toHaveLength(2);
  const ids = new Set<string>();
  await Promise.all(
    calls.map(async (request) => {
      expect(request.url).toBe("https://eu.i.posthog.com/i/v0/e/");
      expect(request.redirect).toBe("manual");
      expect(request.credentials).toBe("omit");
      expect(request.referrerPolicy).toBe("no-referrer");
      expect([...request.headers]).toEqual([
        ["cf-connecting-ip", "0.0.0.0"],
        ["content-type", "application/json"],
      ]);
      const body = await request.text();
      expect(body).not.toContain("PRIVATE");
      const id = /"uuid":"(?<id>[0-9a-f-]{36})"/u.exec(body)?.groups?.id;
      expect(id).toBeDefined();
      if (id !== undefined) {
        ids.add(id);
      }
      expect(JSON.parse(body)).toStrictEqual({
        api_key: key,
        event: "preview_operation",
        timestamp: /"timestamp":"(?<time>[^"]+)"/u.exec(body)?.groups?.time,
        uuid: id,
        distinct_id: id,
        properties: {
          app: "board",
          version: 1,
          hop: "http",
          operation: id,

          traffic: "operational",
          outcome: "denied",
          durationMs: 42,
          status: 401,
          $geoip_disable: true,
          $ip: null,
          $process_person_profile: false,
        },
      });
    }),
  );
  expect(ids.size).toBe(2);
});
it("separates synthetic traffic, cron and Board callbacks", async () => {
  const { ctx, calls, pending, send } = local();
  const board = capturePreview("board", key, ctx, send);
  await capturePreview("board", key, ctx, send, true)?.(http);
  await capturePreview(
    "parcel",
    key,
    ctx,
    send,
  )?.({
    ...http,
    app: "parcel",
    hop: "cron",
    status: 0,
    method: "other",
    decision: "noop",
    outcome: "completed",
  });
  await board?.({ ...http, hop: "expiry", reason: "elapsed", outcome: "Expired", affected: 1 });
  await board?.({ ...http, hop: "callback", outcome: "Pending", dependency: "rejected" });
  await Promise.all(pending);
  const bodies = await Promise.all(calls.map(async (r) => await r.text()));
  expect(bodies.map((b) => b.includes('"traffic":"synthetic"'))).toEqual([
    true,
    true,
    false,
    false,
  ]);
  expect(bodies.join("")).not.toContain("PRIVATE");
});
it("fails closed on missing configuration, mismatches and a closed context", async () => {
  const { ctx, calls, pending, send } = local();
  expect(capturePreview("board", " ", ctx, send)).toBeUndefined();
  expect(capturePreview("board", key, undefined, send)).toBeUndefined();
  const board = capturePreview("board", key, ctx, send);
  await board?.({ ...http, app: "parcel" });
  await board?.({ ...http, status: 200 });
  await board?.({ ...http, hop: "cron" });
  await board?.({ ...http, durationMs: Number.NaN });
  await capturePreview(
    "board",
    key,
    {
      waitUntil: () => {
        throw new Error("closed");
      },
    },
    send,
  )?.(http);
  await Promise.resolve();
  expect(pending).toHaveLength(0);
  expect(calls).toHaveLength(0);
});
it("isolates asynchronous rejection from the actual handler", async () => {
  const { ctx, pending } = local();
  const sink = capturePreview(
    "parcel",
    key,
    ctx,
    async () => await Promise.reject(new Error("offline")),
  );
  const response = new Response(null, { status: 403 });
  let runs = 0;
  const handle = instrument(
    "parcel",
    async () => {
      runs += 1;
      return await Promise.resolve(response);
    },
    sink,
  );
  expect(await handle(new Request("https://example.invalid"), undefined)).toBe(response);
  expect(pending).toHaveLength(1);
  await Promise.all(pending);
  expect(runs).toBe(1);
});

it("distinguishes HTTP acknowledgements from failures without retrying", async () => {
  const { ctx, pending } = local();
  const responses = [
    Response.json({ status: "Ok" }),
    Response.json({ status: 1 }),
    Response.json({ status: "ok" }),
    Response.json({ status: 0 }),
    Response.json({ status: 1 }, { status: 400 }),
    new Response("invalid"),
    Response.redirect("https://example.invalid", 307),
    new Response(" ".repeat(4096) + JSON.stringify({ status: 1 })),
  ];
  await Promise.all(
    responses.map(async (response) => {
      const sink = capturePreview("board", key, ctx, async () => await Promise.resolve(response));
      await sink?.(http);
    }),
  );
  expect(await Promise.all(pending)).toEqual([
    true,
    true,
    false,
    false,
    false,
    false,
    false,
    false,
  ]);
});

it("marks an unclassified probe independently of the supplied operation", async () => {
  const { ctx, pending, send, calls } = local();
  const operation = crypto.randomUUID();
  await capturePreview("board", key, ctx, send, "probe")?.({ ...http, operation });
  await Promise.all(pending);
  const body = await calls[0]?.text();
  expect(body).toContain('"traffic":"probe"');
  expect(body).not.toContain(operation);
});
it("bounds both stalled send and body, without retrying ignored cancellation", async () => {
  const { ctx, pending } = local();
  let calls = 0;
  const stalled = Promise.withResolvers<Response>();
  const sink = capturePreview("board", key, ctx, async () => {
    calls += 1;
    if (calls === 1) {
      return await stalled.promise;
    }
    return new Response(new ReadableStream<Uint8Array>());
  });
  await sink?.(http);
  await sink?.({ ...http });
  expect(await Promise.all(pending)).toEqual([false, false]);
  expect(calls).toBe(2);
});

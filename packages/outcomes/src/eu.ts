import type { Capture } from "./http.ts";

type Preview = "parcel" | "board";
type Receiver = (request: Request) => Promise<Response>;
interface Background {
  waitUntil: (pending: Promise<unknown>) => void;
}
const decisions = new Set(["review", "applied", "noop", "applied_with_review"]);
const validHttp = (status: number, outcome: string) => {
  if (status === 0 || status >= 500) {
    return outcome === "failed";
  }
  if (status === 401 || status === 403) {
    return outcome === "denied";
  }
  if (status >= 400) {
    return outcome === "rejected";
  }
  return status >= 100 && ["served", "unclassified", "rpc_failed"].includes(outcome);
};

const boardOutcome = (entry: Parameters<Capture>[0]) => {
  const { app, version, hop, durationMs, outcome } = entry;
  if (
    hop === "expiry" &&
    outcome === "Expired" &&
    ["elapsed", "unsubscribed", "revoked"].includes(entry.reason)
  ) {
    return { app, version, hop, durationMs, outcome, reason: entry.reason };
  }
  if (
    hop === "callback" &&
    ["Pending", "Failed", "Delivered"].includes(outcome) &&
    ["accepted", "rejected", "signing_failed", "transport_failed"].includes(entry.dependency) &&
    (outcome === "Delivered") === (entry.dependency === "accepted") &&
    Number.isSafeInteger(entry.attempt) &&
    entry.attempt > 0
  ) {
    return {
      app,
      version,
      hop,
      durationMs,
      outcome,
      dependency: entry.dependency,
      attempt: entry.attempt,
    };
  }
  return null;
};

const validStatus = (s: number) => Number.isInteger(s) && s >= 0 && s <= 599;
const project = (app: Preview, entry: Parameters<Capture>[0]) => {
  const { hop, version, durationMs, outcome } = entry;
  if (app !== entry.app || version !== 1 || !Number.isSafeInteger(durationMs) || durationMs < 0) {
    return null;
  }
  if (hop !== "http" && hop !== "cron") {
    return app === "board" ? boardOutcome(entry) : null;
  }
  const { status, decision } = entry;
  if (!validStatus(status)) {
    return null;
  }
  if (hop === "http") {
    if (decision !== undefined || !validHttp(status, outcome)) {
      return null;
    }
  } else if (
    app !== "parcel" ||
    !(
      (status === 500 && outcome === "failed" && decision === undefined) ||
      (status === 0 && outcome === "completed" && decision !== undefined && decisions.has(decision))
    )
  ) {
    return null;
  }
  return { app, version, hop, durationMs, outcome, status, decision };
};

const acknowledged = async (response: Response) => {
  if (response.status !== 200 || response.redirected) {
    await response.body?.cancel();
    return false;
  }
  const reader = response.body;
  if (!reader) {
    return false;
  }
  let length = 0;
  const bytes = new Uint8Array(4096);
  for await (const chunk of reader) {
    if (chunk.length > bytes.length - length) {
      return false;
    }
    bytes.set(chunk, length);
    length += chunk.length;
  }
  const data: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
  return (
    typeof data === "object" &&
    data !== null &&
    "status" in data &&
    (data.status === "Ok" || data.status === 1)
  );
};
const traffic = (hop: string, synthetic: boolean | "probe") => {
  if (hop === "cron") {
    return "synthetic";
  }
  if (synthetic === "probe") {
    return "probe";
  }
  return synthetic ? "synthetic" : "operational";
};
const boundedSend = async (send: Receiver, request: Request, controller: AbortController) => {
  const { promise: timeout, resolve } = Promise.withResolvers<boolean>();
  const deadline = setTimeout(() => {
    resolve(false);
    controller.abort();
  }, 2000);
  try {
    return await Promise.race([timeout, send(request).then(acknowledged)]);
  } finally {
    clearTimeout(deadline);
  }
};
export const capturePreview = (
  app: Preview,
  key: string | undefined,
  ctx: Background | undefined,
  send: Receiver = async (request) => await fetch(request),
  synthetic: boolean | "probe" = false,
) => {
  const submitted = new WeakSet<object>();
  const sink: Capture = (entry) => {
    try {
      const fields = project(app, entry);
      if (!fields || submitted.has(entry)) {
        return;
      }
      const uuid = crypto.randomUUID();
      const controller = new AbortController();
      const init = {
        method: "POST",
        credentials: "omit",
        redirect: "manual",
        referrerPolicy: "no-referrer",
        // WARNING: Use a fresh request and override the default visitor address on non-proxied origins.
        headers: { "content-type": "application/json", "CF-Connecting-IP": "0.0.0.0" },
        signal: controller.signal,
        body: JSON.stringify({
          api_key: key,
          uuid,
          timestamp: new Date().toISOString(),
          event: "preview_operation",
          distinct_id: uuid,
          properties: {
            ...fields,
            traffic: traffic(fields.hop, synthetic),
            operation: uuid,
            $process_person_profile: false,
            $geoip_disable: true,
            $ip: null,
          },
        }),
      } as const;
      const request = new Request("https://eu.i.posthog.com/i/v0/e/", init);
      let registered = false;
      ctx?.waitUntil(
        Promise.resolve()
          .then(async () => {
            if (registered) {
              return await boundedSend(send, request, controller);
            }
            return false;
          })
          .catch(() => false),
      );
      submitted.add(entry);
      registered = true;
    } catch {
      // WARNING: Diagnostics must never change a completed operation or retry an uncertain delivery.
    }
  };
  return (app === "parcel" || app === "board") &&
    ctx &&
    typeof key === "string" &&
    key.trim() !== ""
    ? sink
    : undefined;
};

import type { ReadOutcome } from "./read.ts";

const apps = ["parcel", "board", "memory", "house", "sigen", "tesco"] as const;
export type App = (typeof apps)[number];
type Result =
  | "unclassified"
  | "rpc_failed"
  | "failed"
  | "denied"
  | "rejected"
  | "served"
  | "completed";
export type Decision = "applied" | "applied_with_review" | "review" | "noop";
interface Entry {
  decision?: Decision;
  windowId?: string;
  resumed?: boolean;
  version: 1;
  app: App;
  operation: string;
  attempt: 1;
  hop: "http" | "cron";
  method: "GET" | "POST" | "other";
  status: number;
  outcome: Result;
  durationMs: number;
}
export type CallbackResult = "signing_failed" | "transport_failed" | "accepted" | "rejected";
interface DeliveryEntry {
  dependency: CallbackResult;
  version: 1;
  app: "board";
  operation: string;
  hop: "callback";
  attempt: number;
  outcome: "Pending" | "Failed" | "Delivered";
  durationMs: number;
}
export type ExpiryReason = "revoked" | "unsubscribed" | "elapsed";
interface ExpiryEntry {
  version: 1;
  app: "board";
  operation: string;
  hop: "expiry";
  reason: ExpiryReason;
  outcome: "Expired";
  affected: number;
  durationMs: number;
}
interface SessionAlarm {
  version: 1;
  app: "sigen" | "tesco";
  hop: "session_alarm";
  operation: string;
  attempt: 1;
  durationMs: number;
  outcome: "returned" | "failed";
}
export type Capture = (
  entry: Entry | DeliveryEntry | ReadOutcome | SessionAlarm | ExpiryEntry,
) => undefined | Promise<void>;
const failures = new WeakSet<object>();
export const markFailure = <T extends object>(target: T) => {
  failures.add(target);
  return target;
};
export const rpcFailure = <T extends object>(target: T, sink: Capture | undefined) =>
  sink ? markFailure(target) : target;
export const emit = (capture: Capture, entry: Parameters<Capture>[0]) => {
  try {
    const pending = capture(entry);
    if (pending) {
      pending.catch(() => false);
    }
    return true;
  } catch {
    return false;
  }
};
export const retain = (outcome: Result, durationMs: number, operation: string) =>
  outcome !== "served" || durationMs >= 1000 || operation.startsWith("0");
const resultFor = (hop: Entry["hop"], status: number, method: string, failed: boolean) => {
  if (hop === "cron" && status === 0) {
    return "completed";
  }
  const result = classify(status);
  if (result !== "served") {
    return result;
  }
  if (failed) {
    return "rpc_failed";
  }
  return method === "GET" ? "served" : "unclassified";
};
const classify: (status: number) => Result = (status) => {
  if (status === 401 || status === 403) {
    return "denied";
  }
  if (status >= 400 && status < 500) {
    return "rejected";
  }
  if (status < 100 || status >= 500) {
    return "failed";
  }
  return "served";
};
export const beginRequest = (
  app: App,
  method: string,
  capture: Capture,
  hop: Entry["hop"] = "http",
) => {
  let start: number;
  let operation: string;
  try {
    start = performance.now();
    operation = crypto.randomUUID();
  } catch {
    return () => false;
  }
  return (status: number, owner?: object, response?: object, decision?: Decision) => {
    try {
      const durationMs = Math.round(performance.now() - start);
      const failed =
        Boolean(owner && failures.delete(owner)) || Boolean(response && failures.delete(response));
      const outcome = resultFor(hop, status, method, failed);
      if (!retain(outcome, durationMs, operation)) {
        return false;
      }
      return emit(capture, {
        ...(decision === undefined ? {} : { decision }),
        version: 1,
        app,
        operation,
        attempt: 1,
        hop,
        method: method === "GET" || method === "POST" ? method : "other",
        status,
        outcome,
        durationMs,
      });
    } catch {
      return false;
    }
  };
};
export const instrument = <R extends { method: string }, E, T extends { status: number }>(
  app: App,
  handler: (request: R, env: E) => Promise<T>,
  capture?: Capture,
) => {
  if (!capture) {
    return handler;
  }
  return async (request: R, env: E) => {
    const finish = beginRequest(app, request.method, capture);
    try {
      const response = await handler(request, env);
      finish(response.status, request, response);
      return response;
    } catch (error) {
      finish(0);
      throw error;
    }
  };
};
export const observeCron = async <T>(
  app: App,
  run: () => Promise<T>,
  capture?: Capture,
  decide?: (result: T) => Decision,
) => {
  if (!capture) {
    return await run();
  }
  const finish = beginRequest(app, "other", capture, "cron");
  try {
    const result = await run();
    let decision: Decision | undefined;
    try {
      decision = decide?.(result);
    } catch {
      decision = undefined;
    }
    finish(0, undefined, undefined, decision);
    return result;
  } catch (error) {
    finish(500);
    throw error;
  }
};

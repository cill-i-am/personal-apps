import { emit, observeCron } from "@personal-apps/outcomes/http";
import type { Capture, Decision } from "@personal-apps/outcomes/http";
import { Store } from "./store.ts";
import type { Env, WindowObservation } from "./store.ts";
import type { Rules } from "./app/mail.ts";
import { buildCandidate } from "./candidate.ts";

export const sandbox = "synthetic-mail-v1";
const rules: Rules = new Map([
  ["orders@example.invalid", "IKEA"],
  ["dispatch@example.invalid", "DPD"],
  ["home@example.invalid", "Harry Corry"],
  ["returns@example.invalid", "Scatter Box"],
  ["market@example.invalid", "Amazon"],
  ["post@example.invalid", "An Post"],
]);
const senders = `{${[...rules.keys()].map((s) => `from:${s}`).join(" ")}}`;
const messages: [string, string, string][] = [
  ["orders", "Order confirmed", "Order #DEMO-801"],
  ["orders", "Dispatch confirmation", "Order #DEMO-801\nTracking: DPD-DEMO-801"],
  ["dispatch", "Out for delivery", "Tracking: DPD-DEMO-801"],
  ["market", "Order confirmed", "Order #DEMO-802"],
  ["home", "Dispatch confirmation", "Order #DEMO-803\nCarrier: Example Express"],
  ["post", "Delivery confirmation", "Tracking: AP-DEMO-804"],
  ["returns", "Refund credited", "Order #DEMO-805\nRefund amount: EUR 20.00"],
];
export const mailbox = (epoch: number) => async (raw: string) => {
  const url = new URL(raw);
  if (url.origin !== "https://mail.example.invalid") {
    throw new Error("Only fixtures permitted");
  }
  const queries = url.searchParams.getAll("q");
  if (queries[0] !== undefined) {
    const bounds = /^after:(?<after>-?\d+) before:(?<before>-?\d+) /u.exec(queries[0]);
    if (
      queries.length !== 1 ||
      !bounds ||
      !Number.isSafeInteger(Number(bounds[1])) ||
      !Number.isSafeInteger(Number(bounds[2])) ||
      Number(bounds[1]) >= Number(bounds[2]) ||
      queries[0] !== bounds[0] + senders
    ) {
      throw new Error("Invalid scope");
    }
    const ids = messages.map((_, i) => ({ id: `demo${i}` })).toReversed();
    const tokens = url.searchParams.getAll("pageToken");
    if (!tokens.length) {
      return await Promise.resolve({ messages: ids.slice(0, 4), nextPageToken: "older" });
    }
    if (tokens.length === 1 && tokens[0] === "older") {
      return { messages: ids.slice(4) };
    }
    throw new Error("Invalid page token");
  }
  const id = url.pathname.split("/").at(-1);
  const i = messages.findIndex((_, index) => id === `demo${index}`);
  const message = messages[i];
  if (!message) {
    throw new Error("Invalid message ID");
  }
  const [sender, subject, body] = message;
  return {
    id,
    internalDate: String((epoch - 60 + i) * 1000),
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: `${sender}@example.invalid` },
        {
          name: "Authentication-Results",
          value: "mx.google.com; dmarc=pass header.from=example.invalid",
        },
        { name: "Subject", value: subject },
      ],
      body: { data: btoa(body) },
    },
  };
};
const execute = async (env: Env, now: number, observe: WindowObservation | undefined) => {
  const store = new Store(env, sandbox);
  const { book } = await store.load();
  const first = book.rows[0]?.events[0];
  if (book.rows[0] && !first) {
    throw new Error("Missing fixture event");
  }
  const epoch = first ? Math.floor(Date.parse(first.at) / 1000) + 60 : (book.state.end ?? now);
  return await store.reconcileObserved(mailbox(epoch), rules, now, observe);
};
export const runDemo = async (env: Env, now = Math.floor(Date.now() / 1000)) => {
  const { result } = await execute(env, now, undefined);
  return result;
};
const classify: (value: Awaited<ReturnType<typeof execute>>) => Decision = ({
  changed,
  result,
}) => {
  if (changed) {
    return result.flagged > 0 ? "applied_with_review" : "applied";
  }
  return result.flagged > 0 ? "review" : "noop";
};
export const scheduledDemo = async (env: Env, capture?: Capture) => {
  if (!capture) {
    await runDemo(env);
    return;
  }
  const observation: WindowObservation = {};
  let pending: Promise<boolean> | undefined;
  const enrich = async (entry: Parameters<Capture>[0]) => {
    const { checkpoint } = observation;
    if (!checkpoint || entry.hop !== "cron") {
      return emit(capture, entry);
    }
    const { start, end, resumed } = checkpoint;
    const input = new TextEncoder().encode(`${sandbox}:${start}:${end}`);
    const bytes = await crypto.subtle.digest("SHA-256", input);
    const windowId = Array.from(new Uint8Array(bytes), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    return emit(capture, { ...entry, windowId, resumed });
  };
  const report: Capture = (entry) => {
    pending = enrich(entry).catch(() => false);
  };
  try {
    await observeCron(
      "parcel",
      async () => await execute(env, Math.floor(Date.now() / 1000), observation),
      report,
      classify,
    );
  } finally {
    await pending;
  }
};
export const checked = async (name: string) => {
  if (name !== "Example Express") {
    return false;
  }
  const documentation = "https://example.invalid/fixture/v1";
  const { adapter, active } = buildCandidate(
    {
      name,
      documentation,
      revision: "fixture-v1",
      code: "TRANSIT",
      status: "shipped",
    },
    new Set([documentation]),
  );
  return (
    !active && adapter.normalize(await adapter.fetchStatus("SYNTHETIC-ONLY")).status === "shipped"
  );
};

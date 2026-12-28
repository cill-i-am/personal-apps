import { ConnectionStatus } from "@personal/sigen";
import type { SigenFailure } from "@personal/sigen";
import { Command } from "@personal/sigen/controls";
import { EnergyHistory } from "@personal/sigen/history";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { accountFixture } from "./account.fixture.js";

type Account = ReturnType<typeof accountFixture>;

const pathsFor = <State extends string, Edge extends { event: string; to: State }>(
  initial: State,
  graph: Record<State, readonly Edge[]>,
) => {
  const paths: { name: string; steps: Edge[] }[] = [];
  const prefixes = new Map<State, Edge[]>([[initial, []]]);
  for (const [from, prefix] of prefixes) {
    for (const edge of graph[from]) {
      const steps = [...prefix, edge];
      paths.push({ name: `${from} → ${edge.event} → ${edge.to}`, steps });
      if (!prefixes.has(edge.to)) {
        prefixes.set(edge.to, steps);
      }
    }
  }
  if (prefixes.size !== Object.keys(graph).length) {
    throw new Error("Unreachable account model state");
  }
  return paths;
};

type Status = Command["phase"]["status"];
interface CommandEdge {
  event:
    | "prepare"
    | "approve"
    | "alter"
    | "execute"
    | "disable"
    | "drift"
    | "loseReply"
    | "loseMarker"
    | "loseReceipt"
    | "loseVerification"
    | "unavailable"
    | "retry"
    | "reenroll";
  to: Status;
  error?: SigenFailure["reason"];
  writes: 0 | 1;
}

const commands = pathsFor<Status | "empty", CommandEdge>("empty", {
  empty: [{ event: "prepare", to: "prepared", writes: 0 }],
  prepared: [
    { event: "execute", to: "prepared", error: "ApprovalRequired", writes: 0 },
    { event: "alter", to: "prepared", error: "Conflict", writes: 0 },
    { event: "approve", to: "approved", writes: 0 },
  ],
  approved: [
    {
      event: "disable",
      to: "approved",
      error: "UnsupportedCapability",
      writes: 0,
    },
    {
      event: "loseMarker",
      to: "approved",
      error: "StorageUnavailable",
      writes: 0,
    },
    { event: "drift", to: "rejected", writes: 0 },
    { event: "reenroll", to: "rejected", writes: 0 },
    { event: "loseReply", to: "outcome_unknown", writes: 1 },
    {
      event: "loseReceipt",
      to: "dispatching",
      error: "StorageUnavailable",
      writes: 1,
    },
    {
      event: "loseVerification",
      to: "accepted",
      error: "StorageUnavailable",
      writes: 1,
    },
    { event: "execute", to: "verified", writes: 1 },
  ],
  dispatching: [{ event: "retry", to: "verified", writes: 1 }],
  accepted: [{ event: "retry", to: "verified", writes: 1 }],
  outcome_unknown: [
    { event: "unavailable", to: "outcome_unknown", writes: 1 },
    { event: "retry", to: "verified", writes: 1 },
  ],
  rejected: [
    { event: "retry", to: "rejected", writes: 0 },
    { event: "approve", to: "rejected", error: "Conflict", writes: 0 },
  ],
  verified: [
    { event: "retry", to: "verified", writes: 1 },
    { event: "approve", to: "verified", error: "Conflict", writes: 1 },
  ],
});

const identity = {
  commandId: "55555555-5555-4555-8555-555555555555",
  stationId: "12345",
};
const change = {
  limit: { kind: "limited", watts: 2000 },
  operation: "set_solar_power_limit",
};

const readCommand = async (account: Account) => {
  const { post } = await account.restart();
  const response = await post("/v1/get_command", identity);
  expect(response.status).toBe(200);
  return Schema.decodeUnknownSync(Command)(await response.json());
};

const commandStep = async (account: Account, edge: CommandEdge) => {
  const { provider } = account;
  provider.enabled = edge.event !== "disable";
  provider.loseReply = edge.event === "loseReply";
  provider.readUnavailable = edge.event === "unavailable";
  if (edge.event === "drift") {
    provider.limit = "4";
  }
  if (edge.event === "loseMarker") {
    provider.failCommandWrite = "dispatching";
  }
  if (edge.event === "loseReceipt") {
    provider.failCommandWrite = "accepted";
  }
  if (edge.event === "loseVerification") {
    provider.failCommandWrite = "verified";
  }
  const api = await account.restart();
  if (edge.event === "prepare") {
    const prepared = await api.post("/v1/prepare_command", {
      ...identity,
      change,
    });
    expect(prepared.status).toBe(200);
    expect(await prepared.json()).toMatchObject({
      phase: { status: "prepared" },
      review: { ...identity, change },
    });
  } else if (edge.event === "approve" || edge.event === "alter") {
    const { review } = await readCommand(account);
    const approval = await api.post("/v1/approve_command", {
      ...identity,
      change,
      current: review.current,
      mode: "once",
      reviewFingerprint: edge.event === "alter" ? "0".repeat(64) : review.reviewFingerprint,
    });
    expect(approval.status).toBe(edge.error ? 409 : 200);
    if (edge.error) {
      expect(await approval.json()).toEqual({ error: edge.error });
    }
  } else {
    if (edge.event === "reenroll") {
      expect(await api.enroll()).toMatchObject({ status: 200 });
    }
    const result = await api.call("execute_command", identity);
    if (edge.error) {
      expect(result.isError).toBe(true);
      expect(result.content).toMatchObject([{ text: edge.error }]);
    } else {
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        phase: { status: edge.to },
      });
    }
  }
  provider.failCommandWrite = null;
  const observed = await readCommand(account);
  expect(observed.phase.status).toBe(edge.to);
  expect(account.writes()).toBe(edge.writes);
  if (edge.event === "loseMarker") {
    const restored = await account.restart();
    expect(await restored.call("execute_command", identity)).toMatchObject({
      structuredContent: { phase: { status: "verified" } },
    });
    expect(account.writes()).toBe(1);
  }
};

describe("command paths across authenticated HTTP, MCP and account reconstruction", () => {
  it.each(commands)("$name", async ({ steps }) => {
    const account = accountFixture();
    const api = await account.restart();
    expect(await api.enroll()).toMatchObject({ status: 200 });
    await Effect.runPromise(
      Effect.forEach(
        steps,
        (edge) =>
          Effect.promise(async () => {
            await commandStep(account, edge);
          }),
        { discard: true },
      ),
    );
  });
});

type RenewalState =
  | "disconnected"
  | "ready"
  | "retry"
  | "refreshing"
  | "unverified"
  | "renewed"
  | "reauthentication_required";
interface RenewalEdge {
  event:
    | "enroll"
    | "budget"
    | "readDenied"
    | "loseTokens"
    | "loseEvidence"
    | "reject"
    | "alarm"
    | "read";
  to: RenewalState;
  calls: number;
}
const renewals = pathsFor<RenewalState, RenewalEdge>("disconnected", {
  disconnected: [{ event: "enroll", to: "ready", calls: 0 }],
  ready: [
    { event: "budget", to: "retry", calls: 0 },
    { event: "loseTokens", to: "refreshing", calls: 1 },
    { event: "loseEvidence", to: "unverified", calls: 1 },
    { event: "reject", to: "reauthentication_required", calls: 1 },
    { event: "alarm", to: "renewed", calls: 1 },
  ],
  retry: [{ event: "alarm", to: "renewed", calls: 1 }],
  refreshing: [{ event: "alarm", to: "reauthentication_required", calls: 1 }],
  unverified: [{ event: "alarm", to: "renewed", calls: 1 }],
  renewed: [{ event: "read", to: "renewed", calls: 1 }],
  reauthentication_required: [
    { event: "readDenied", to: "reauthentication_required", calls: 1 },
    { event: "alarm", to: "reauthentication_required", calls: 1 },
    { event: "enroll", to: "ready", calls: 1 },
  ],
});

const renewalStep = async (account: Account, edge: RenewalEdge) => {
  const { provider } = account;
  provider.failRenewalWrite = edge.event === "loseTokens";
  provider.failVerificationWrite = edge.event === "loseEvidence";
  provider.refreshRejected = edge.event === "reject";
  provider.admitted = edge.event !== "budget";
  const api = await account.restart();
  if (edge.event === "enroll") {
    expect(await api.enroll()).toMatchObject({ status: 200 });
  } else if (edge.event === "readDenied") {
    const before = account.traffic.length;
    expect(await api.call("get_station", { stationId: "12345" })).toMatchObject({
      isError: true,
      content: [{ text: "AuthenticationRequired" }],
    });
    expect(await api.post("/v1/get_station", { stationId: "12345" })).toMatchObject({
      status: 503,
    });
    expect(account.traffic).toHaveLength(before);
  } else if (edge.event === "read") {
    const station = await api.call("get_station", { stationId: "12345" });
    expect(station.structuredContent).toMatchObject({
      name: "Synthetic station",
    });
  } else {
    const prior = account.record();
    if (prior.session.phase === "ready" && prior.renewals.length === 0) {
      account.expire();
    }
    const result = await Effect.runPromise(api.alarm.pipe(Effect.result));
    if (edge.event === "budget") {
      expect(result).toMatchObject({
        failure: { reason: "RateLimited", requestNotSent: true },
      });
    } else if (provider.failRenewalWrite || provider.failVerificationWrite) {
      expect(result).toMatchObject({
        failure: { reason: "StorageUnavailable" },
      });
    } else {
      expect(result._tag).toBe("Success");
    }
  }
  const restored = await account.restart();
  const response = await restored.post("/v1/connection_status", {});
  const health = Schema.decodeUnknownSync(ConnectionStatus)(await response.json());
  const revoked = edge.to === "reauthentication_required" || edge.to === "refreshing";
  expect(health.state).toBe(revoked ? "reauthentication_required" : "connected");
  expect(health.controls).toBe("disabled_pending_acceptance");
  expect(account.renewals()).toBe(edge.calls);
  const record = account.record();
  expect(record.session.phase).toBe(revoked ? edge.to : "ready");
  expect(account.alarm() === null).toBe(edge.to === "reauthentication_required");
  expect(JSON.stringify(record)).not.toMatch(/access-|refresh-|synthetic-password/u);
  if (edge.to === "renewed" || edge.to === "unverified") {
    expect(health.successfulRenewals).toBe(1);
    expect(record.renewals.at(-1)?.verification !== undefined).toBe(edge.to === "renewed");
  }
};

describe("alarm recovery across restored encrypted sessions", () => {
  it.each(renewals)("$name", async ({ steps }) => {
    const account = accountFixture();
    await Effect.runPromise(
      Effect.forEach(
        steps,
        (edge) =>
          Effect.promise(async () => {
            await renewalStep(account, edge);
          }),
        { discard: true },
      ),
    );
  });
});

it("denies wrong roles before provider work and preserves slow, staggered station history on both transports", async () => {
  const account = accountFixture();
  const api = await account.restart();
  const input = { date: "2026-10-25", period: "day", stationId: "12345" };
  expect(await api.post("/admin/session", {})).toMatchObject({ status: 401 });
  expect(await api.post("/mcp", {}, account.operator)).toMatchObject({
    status: 401,
  });
  expect(await api.post("/v1/get_energy_history", input, account.operator)).toMatchObject({
    status: 401,
  });
  expect(account.traffic).toHaveLength(0);
  expect(await api.enroll()).toMatchObject({ status: 200 });
  const before = account.traffic.length;
  account.provider.slow = true;
  const pending = api.post("/v1/get_energy_history", input);
  await account.waiting;
  account.release(undefined);
  const response = await pending;
  expect(response.status).toBe(200);
  const result = Schema.decodeUnknownSync(EnergyHistory)(await response.json());
  expect(account.traffic).toHaveLength(before + 2);
  expect(result.timezone).toBe("Europe/London");
  expect(result.series[0]?.samples[0]).toMatchObject({
    utcCandidates: [Date.parse("2026-10-25T00:30Z"), Date.parse("2026-10-25T01:30Z")],
    value: null,
  });
  expect(result.series[1]?.samples.map((sample) => sample.value)).toEqual([1000, -2000]);
  const mcp = await api.call("get_energy_history", input);
  expect(account.traffic).toHaveLength(before + 4);
  const actual = Schema.decodeUnknownSync(EnergyHistory)(mcp.structuredContent);
  expect({ ...actual, fetchedAt: 0 }).toEqual({ ...result, fetchedAt: 0 });
  const forecast = await api.call("get_forecast", input);
  expect(forecast.structuredContent).toMatchObject({
    availability: "no_data",
    series: [],
  });
  account.provider.stationId = 54_321;
  expect(await api.post("/v1/get_energy_history", input)).toMatchObject({
    status: 403,
  });
  account.provider.stationId = 12_345;
  account.provider.readUnavailable = true;
  expect(await api.post("/v1/get_energy_history", input)).toMatchObject({
    status: 503,
  });
  const unavailable = await api.call("get_energy_history", input);
  expect(unavailable.isError).toBe(true);
  expect(unavailable.content).toMatchObject([{ text: "UpstreamUnavailable" }]);
});

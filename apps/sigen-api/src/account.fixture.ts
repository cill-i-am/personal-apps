import { createHash } from "node:crypto";

import { failure } from "@personal/sigen";
import { makeSigenClientWithBudget } from "@personal/sigen/client";
import type { Command } from "@personal/sigen/controls";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vitest";

import { flow, providerStation } from "@personal/sigen/test-fixtures/provider";
import { CommandBook, makeCommands } from "./commands.js";
import type { OperationName } from "./contracts.js";
import { makeHttpHandler } from "./http.js";
import { SessionRecord, emptySession, makeSession } from "./session.js";

const owner = "a".repeat(64);
const operator = "b".repeat(64);
const hash = (value: string) => Redacted.make(createHash("sha256").update(value).digest("hex"));

const history = {
  chartData: {
    dataSeries: [
      { id: "GRID", points: [{ time: "20261025 01:30", value: null }] },
      {
        id: "TO_LOAD",
        points: [
          { time: "20261025 01:15", value: 1 },
          { time: "20261025 01:30", value: -2 },
        ],
      },
    ],
    unit: "kW",
  },
  sankeyData: { links: [] },
  stationCards: [],
};

const ok = (data: object | null) => Response.json({ code: 0, data });
const rejected = (status: number) => new Response("private synthetic diagnostic", { status });

export const accountFixture = () => {
  const station = { ...providerStation(1), stationName: "Synthetic station" };
  let sessionRecord = emptySession;
  let book: CommandBook | null = null;
  let alarmAt: number | null = null;
  let writes = 0;
  let renewals = 0;
  const traffic: string[] = [];
  const waiting = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const provider = {
    admitted: true,
    enabled: false,
    slow: false,
    failCommandWrite: null as Command["phase"]["status"] | null,
    failRenewalWrite: false,
    failVerificationWrite: false,
    limit: "3",
    loseReply: false,
    readUnavailable: false,
    refreshRejected: false,
    stationId: station.stationId,
  };
  const respond = (path: string) => {
    switch (path) {
      case "/device/owner/station/home": {
        return ok({ ...station, stationId: provider.stationId });
      }
      case "/device/sigen/station/energyflow": {
        return ok({ ...flow, loadPower: null });
      }
      case "/device/energy-profile/solar/limit/12345": {
        return provider.readUnavailable ? rejected(503) : ok({ powerLimit: provider.limit });
      }
      case "/data-process/sigen/station/statistics/v1/energy": {
        return provider.readUnavailable ? rejected(503) : ok(history);
      }
      case "/data-process/sigen/station/ai/all/prediction/v1": {
        return ok({
          chartData: { dataSeries: [], unit: "" },
          estimatedDate: "",
          status: 0,
        });
      }
      default: {
        throw new Error("Unrecognized synthetic provider request");
      }
    }
  };
  const http = HttpClient.make((request, url) =>
    Effect.gen(function* syntheticProvider() {
      expect(url.origin).toBe("https://api-eu.sigencloud.com");
      traffic.push(url.pathname);
      const reply = (response: Response) => HttpClientResponse.fromWeb(request, response);
      if (url.pathname === "/auth/oauth/token") {
        expect(request.method).toBe("POST");
        if (request.body._tag !== "Uint8Array") {
          throw new Error("Expected form data");
        }
        const form = new URLSearchParams(new TextDecoder().decode(request.body.body));
        if (form.get("grant_type") === "refresh_token") {
          expect(form.get("refresh_token")).toBe(`refresh-${renewals}`);
          renewals += 1;
          if (provider.refreshRejected) {
            return reply(rejected(401));
          }
        }
        return reply(
          Response.json({
            access_token: `access-${renewals}`,
            expires_in: 3600,
            refresh_token: `refresh-${renewals}`,
          }),
        );
      }
      expect(request.headers["authorization"]).toBe(`Bearer access-${renewals}`);
      if (request.method === "PUT") {
        expect(url.pathname).toBe("/device/energy-profile/solar/limit");
        expect(book?.commands[0]?.phase.status).toBe("dispatching");
        if (request.body._tag !== "Uint8Array") {
          throw new Error("Expected a solar limit payload");
        }
        const body = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({
              powerLimit: Schema.String,
              stationId: Schema.Literal(12_345),
            }),
          ),
        )(new TextDecoder().decode(request.body.body));
        writes += 1;
        provider.limit = body.powerLimit;
        return reply(provider.loseReply ? rejected(503) : ok(null));
      }
      expect(request.method).toBe("GET");
      if (provider.slow && url.pathname.startsWith("/data-process/")) {
        waiting.resolve(undefined);
        yield* Effect.promise(async () => {
          await release.promise;
        });
      }
      return reply(respond(url.pathname));
    }),
  );
  const restart = Effect.gen(function* reconstructAccount() {
    const client = yield* makeSigenClientWithBudget({
      beforeRequest: Effect.suspend(() =>
        provider.admitted ? Effect.void : Effect.fail(failure("RateLimited")),
      ),
      rateLimited: () => Effect.void,
    }).pipe(Effect.provideService(HttpClient.HttpClient, http));
    const enabled = provider.enabled ? (["set_solar_power_limit"] as const) : [];
    const session = yield* makeSession<never>(
      {
        read: Effect.sync(() =>
          Schema.decodeUnknownSync(SessionRecord)(structuredClone(sessionRecord)),
        ),
        write: (record, nextAlarm) =>
          Effect.suspend(() => {
            if (
              (provider.failRenewalWrite && record.successfulRenewals > 0) ||
              (provider.failVerificationWrite && record.renewals.at(-1)?.verification !== undefined)
            ) {
              return Effect.fail(failure("StorageUnavailable"));
            }
            sessionRecord = structuredClone(record);
            alarmAt = nextAlarm;
            return Effect.void;
          }),
      },
      Redacted.make("ab".repeat(32)),
      client,
      enabled,
    );
    const commands = makeCommands<never>(
      {
        read: Effect.sync(() =>
          book === null ? null : Schema.decodeUnknownSync(CommandBook)(structuredClone(book)),
        ),
        write: (next) =>
          Effect.suspend(() => {
            if (next.commands[0]?.phase.status === provider.failCommandWrite) {
              return Effect.fail(failure("StorageUnavailable"));
            }
            book = structuredClone(next);
            return Effect.void;
          }),
      },
      { run: session.withConnection },
      client,
      enabled,
    );
    const handler = makeHttpHandler({
      capabilities: { ...session, ...commands },
      disconnect: session.disconnect,
      enroll: session.enroll,
      operatorHash: hash(operator),
      ownerHash: hash(owner),
      rateLimit: Effect.succeed(true),
      report: session.report,
    });
    const send = async (request: Request) => await Effect.runPromise(handler(request));
    const post = async (path: string, input: object, bearer = owner) =>
      await send(
        new Request(`https://sigen.invalid${path}`, {
          body: JSON.stringify(input),
          headers: {
            authorization: `Bearer ${bearer}`,
            "content-type": "application/json",
          },
          method: "POST",
        }),
      );
    const call = async (name: OperationName, args: Record<string, unknown>) => {
      const sdk = new Client({ name: "account-model", version: "1" });
      try {
        await sdk.connect(
          new StreamableHTTPClientTransport(new URL("https://sigen.invalid/mcp"), {
            fetch: async (input, init) => await send(new Request(input, init)),
            requestInit: { headers: { authorization: `Bearer ${owner}` } },
          }),
        );
        return await sdk.callTool({ arguments: args, name });
      } finally {
        await sdk.close();
      }
    };
    return {
      call,
      post,
      enroll: async () =>
        await post(
          "/admin/session",
          {
            password: "synthetic-password",
            stationId: "12345",
            username: "test@example.invalid",
          },
          operator,
        ),
      alarm: session.onAlarm,
    };
  });
  return {
    alarm: () => alarmAt,
    expire: () => {
      if (sessionRecord.session.phase !== "ready") {
        throw new Error("No ready session");
      }
      sessionRecord = {
        ...sessionRecord,
        session: { ...sessionRecord.session, expiresAt: 1 },
      };
    },
    operator,
    provider,
    record: () => sessionRecord,
    renewals: () => renewals,
    restart: async () => await Effect.runPromise(restart),
    traffic,
    waiting: waiting.promise,
    release: release.resolve,
    writes: () => writes,
  };
};

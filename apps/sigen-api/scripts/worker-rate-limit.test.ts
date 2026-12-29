import { Providers } from "@alchemy.run/cloudflare";
import { NodeServices } from "@effect/platform-node";
import { AlchemyContext, Stack, Stage } from "alchemy";
import { ConfigProvider, Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import SigenApi from "../src/worker.js";
import { requireNativeBindings } from "./private-release.js";

const input = "SIGEN_OWNER_LIMIT_NAMESPACE_ID";
const expectedBinding = {
  bindings: [
    {
      name: "SIGEN_OWNER_LIMIT",
      namespaceId: "12345",
      simple: { limit: 30, period: 60 },
      type: "ratelimit",
    },
  ],
};

const synthesize = () =>
  Effect.gen(function* synthesizeWorker() {
    yield* SigenApi;
    return yield* Stack;
  }).pipe(
    Effect.provideService(Stack, {
      actions: {},
      bindings: {},
      name: "SigenApi",
      resources: {},
      stage: "prod",
    }),
    Effect.provideService(Stage, "prod"),
    Effect.provideService(Providers, {
      get: () => {
        throw new Error("Cloudflare provider resolution forbidden in synthetic synthesis");
      },
      kind: "ProviderCollection",
      providers: {},
    }),
    Effect.provideService(AlchemyContext, {
      adopt: false,
      dev: false,
      dotAlchemy: ".alchemy-synthetic-unused",
      updateStateStore: false,
    }),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          preserveEmptyStrings: true,
          env: {
            SIGEN_OWNER_LIMIT_NAMESPACE_ID: "54321",
            SIGEN_OWNER_TOKEN_SHA256: "a".repeat(64),
            SIGEN_OPERATOR_TOKEN_SHA256: "b".repeat(64),
            SIGEN_SESSION_ENCRYPTION_KEY: "c".repeat(64),
            SIGEN_CONTROLS_ENABLED: "false",
            SIGEN_ENABLED_OPERATIONS: "",
            SIGEN_ENABLED_ACTIVE_PROFILE_LIMITS: "",
          },
        }),
      ),
    ),
    Effect.provide(NodeServices.layer),
    Effect.scoped,
  );

describe("existing native owner rate-limit deployment binding", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([undefined, "", "0", "-1", "1.5", "9007199254740992", "invalid"])(
    "refuses absent or invalid release-only namespace %s",
    async (value) => {
      vi.stubEnv(input, value);
      await expect(Effect.runPromise(synthesize())).rejects.toThrow();
    },
  );

  it("synthesizes one native limiter without capturing a runtime namespace config", async () => {
    vi.stubEnv(input, "12345");
    const plan = await Effect.runPromise(synthesize());
    expect(Object.keys(plan.resources)).toEqual(["SigenApi"]);
    const bindings = plan.bindings["SigenApi"] ?? [];
    requireNativeBindings(bindings, "12345");
    expect(() => {
      requireNativeBindings(bindings, "54321");
    }).toThrow("namespace mismatch");
    expect(bindings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sid: "SIGEN_OWNER_LIMIT", data: expectedBinding }),
      ]),
    );
    expect(bindings.map((binding) => binding.sid).toSorted()).toEqual(
      ["SIGEN_OWNER_LIMIT", "SigenAccountObject"].toSorted(),
    );
    const props: unknown = plan.resources["SigenApi"]?.Props;
    if (
      props === null ||
      typeof props !== "object" ||
      !("env" in props) ||
      props.env === null ||
      typeof props.env !== "object"
    ) {
      throw new Error("Missing synthesized Worker environment");
    }
    expect(Object.keys(props.env).toSorted()).toEqual([
      "SIGEN_CONTROLS_ENABLED",
      "SIGEN_ENABLED_ACTIVE_PROFILE_LIMITS",
      "SIGEN_ENABLED_OPERATIONS",
      "SIGEN_OPERATOR_TOKEN_SHA256",
      "SIGEN_OWNER_TOKEN_SHA256",
      "SIGEN_SESSION_ENCRYPTION_KEY",
    ]);
  });
});

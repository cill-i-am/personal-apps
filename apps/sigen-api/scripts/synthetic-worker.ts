import { Providers } from "@alchemy.run/cloudflare";
import { NodeServices } from "@effect/platform-node";
import { AlchemyContext, Stack, Stage } from "alchemy";
import { ConfigProvider, Effect } from "effect";
import SigenApi from "../src/worker.js";

export const syntheticEnvironment = {
  SIGEN_OWNER_TOKEN_SHA256: "a".repeat(64),
  SIGEN_OPERATOR_TOKEN_SHA256: "b".repeat(64),
  SIGEN_SESSION_ENCRYPTION_KEY: "c".repeat(64),
  SIGEN_CONTROLS_ENABLED: "false",
  SIGEN_ENABLED_OPERATIONS: "",
  SIGEN_ENABLED_ACTIVE_PROFILE_LIMITS: "",
};
export const synthesize = () =>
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
            ...syntheticEnvironment,
          },
        }),
      ),
    ),
    Effect.provide(NodeServices.layer),
    Effect.scoped,
  );

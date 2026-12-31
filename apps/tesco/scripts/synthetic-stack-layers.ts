import { Providers } from "@alchemy.run/cloudflare";
import { inMemoryState } from "alchemy/State";
import { Layer } from "effect";

const offline = Layer.succeed(Providers, {
  kind: "ProviderCollection",
  providers: {},
  get: () => {
    throw new Error("Provider resolution forbidden");
  },
});
const memory = inMemoryState();

export const providers = () => offline;
export const state = () => memory;

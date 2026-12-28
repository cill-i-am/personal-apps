import type { Response as WorkerResponse } from "@cloudflare/workers-types";
import { bridgeHttpResponse } from "@personal-apps/native-http";
import { Effect } from "effect";

export const handleMcpProbe = (native: Response | WorkerResponse) =>
  Effect.succeed(bridgeHttpResponse(native));

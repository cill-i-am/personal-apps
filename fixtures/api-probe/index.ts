import type { Response as WorkerResponse } from "@cloudflare/workers-types";
import { bridgeHttpResponse } from "@personal-apps/native-http";
import { Effect } from "effect";

export const handleApiProbe = (delegate: () => Promise<Response | WorkerResponse>) =>
  Effect.promise(delegate).pipe(Effect.map(bridgeHttpResponse));

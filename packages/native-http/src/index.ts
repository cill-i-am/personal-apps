import type { Response as WorkerResponse } from "@cloudflare/workers-types";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

type IncomingResponse = Response | WorkerResponse;

export const bridgeHttpResponse = (incoming: IncomingResponse) => {
  if (incoming.status === 101) {
    return HttpServerResponse.raw(incoming, { status: 101 });
  }
  if (!(incoming instanceof Response)) {
    throw new TypeError("Expected a native web Response from the current runtime");
  }
  return HttpServerResponse.fromWeb(incoming);
};

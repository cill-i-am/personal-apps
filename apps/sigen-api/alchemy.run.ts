import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";

import SigenApi from "./src/worker.js";

export default Alchemy.Stack(
  "SigenApi",
  {
    providers: Cloudflare.providers(),
    secrets: Alchemy.Secrets.ProcessEnv(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* deploySigen() {
    const stage = yield* Alchemy.Stage;
    if (stage !== "prod") {
      return yield* Effect.die("The private Sigen stack requires --stage prod.");
    }
    const worker = yield* SigenApi;
    return {
      apiUrl: worker.url,
      versionId: worker.versionId,
      workerName: worker.workerName,
    };
  }),
);

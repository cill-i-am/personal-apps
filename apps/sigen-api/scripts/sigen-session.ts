import { constants } from "node:fs";
import { open } from "node:fs/promises";

import { NodeServices } from "@effect/platform-node";
import { Effect, Redacted, Schema } from "effect";
import { Prompt } from "effect/cli";

import { readJson } from "../src/http.js";
import { SessionReport } from "../src/session.js";
import { ConnectionStatus, Enrollment, FailureReason, StationId } from "@personal/sigen";

const OperatorFile = Schema.Struct({
  operatorToken: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  origin: Schema.String.check(Schema.isPattern(/^https:\/\/sigen-api\.[a-z0-9-]+\.workers\.dev$/u)),
  stationId: StationId,
});
const [file, action] = process.argv.slice(2);
const method = new Map([
  ["enroll", "POST"],
  ["status", "GET"],
  ["disconnect", "DELETE"],
]).get(action ?? "");
if (file === undefined || method === undefined) {
  throw new Error("Usage: sigen-session.ts /absolute/protected.json enroll|status|disconnect");
}

const readResponse = async (response: Response) =>
  await Effect.runPromise(readJson(response).pipe(Effect.scoped));
let publicFailure: typeof FailureReason.Type | undefined;
let upstreamHttpStatus: number | undefined;
try {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  if (
    O_RDONLY !== 0 ||
    !Number.isInteger(Math.log2(O_NOFOLLOW)) ||
    !Number.isInteger(Math.log2(O_NONBLOCK)) ||
    O_NOFOLLOW === O_NONBLOCK
  ) {
    throw new Error("Unsupported protected file open flags");
  }
  const handle = await open(file, O_RDONLY + O_NOFOLLOW + O_NONBLOCK);
  let config: typeof OperatorFile.Type;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.mode % 0o100 !== 0 || stat.size > 65_536) {
      throw new Error("Use a protected regular file");
    }
    config = Schema.decodeUnknownSync(Schema.fromJsonString(OperatorFile), {
      onExcessProperty: "error",
    })(await handle.readFile("utf-8"));
  } finally {
    await handle.close();
  }
  const init: RequestInit = {
    headers: {
      authorization: `Bearer ${config.operatorToken}`,
      "content-type": "application/json",
    },
    method,
    redirect: "error",
  };
  if (action === "enroll") {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error("Enrollment requires an interactive terminal");
    }
    const enrollment = await Effect.runPromise(
      Effect.gen(function* promptForEnrollment() {
        const username = yield* Prompt.String({ message: "mySigen username" });
        const password = yield* Prompt.Hidden({
          message: "mySigen password (hidden)",
        });
        const input = yield* Schema.decodeUnknownEffect(Enrollment)({
          password: Redacted.value(password),
          stationId: config.stationId,
          username,
        });
        return Redacted.make(input);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    );
    init.body = JSON.stringify(Redacted.value(enrollment));
  }
  const response = await fetch(`${config.origin}/admin/session`, {
    ...init,
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    const rejected = Schema.decodeUnknownSync(
      Schema.Struct({
        error: FailureReason,
        upstreamHttpStatus: Schema.optionalKey(
          Schema.Number.check(Schema.isInt(), Schema.isBetween({ maximum: 599, minimum: 100 })),
        ),
      }),
    )(await readResponse(response));
    publicFailure = rejected.error;
    ({ upstreamHttpStatus } = rejected);
    throw new Error("Operator request failed");
  }
  if (action === "disconnect") {
    if (response.status !== 204) {
      throw new Error("Unconfirmed disconnect");
    }
    process.stdout.write("Disconnected. No physical settings were changed.\n");
  } else {
    const raw = await readResponse(response);
    const result =
      action === "status"
        ? Schema.decodeUnknownSync(SessionReport)(raw)
        : Schema.decodeUnknownSync(ConnectionStatus)(raw);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
} catch {
  process.stderr.write(
    `Sigen operator request failed${publicFailure === undefined ? "" : `: ${publicFailure}`}${upstreamHttpStatus === undefined ? "" : ` (provider HTTP ${upstreamHttpStatus})`}. No credential details were logged. Check status before retrying enrollment.\n`,
  );
  process.exitCode = 1;
}

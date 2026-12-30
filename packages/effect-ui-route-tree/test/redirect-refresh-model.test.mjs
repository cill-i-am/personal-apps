import test from "node:test";
import { redirectTraces, runRedirectTrace } from "./redirect-refresh-model-case.mts";

await Promise.all(
  redirectTraces.map(async (trace) => {
    await test(`redirect refresh model: ${trace.command} → ${trace.outcome}`, async () => {
      await runRedirectTrace(trace);
    });
  }),
);

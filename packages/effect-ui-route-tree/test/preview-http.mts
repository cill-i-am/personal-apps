import assert from "node:assert/strict";
import { listen, shutdown } from "./report-server.mts";
import { createServer } from "node:http";
import { Effect } from "effect";
import { unavailable } from "effect-ui-route-tree";

export const runRecipe = async (module: unknown, args: readonly unknown[]) => {
  assert.ok(
    typeof module === "object" &&
      module !== null &&
      "execute" in module &&
      typeof module.execute === "function",
  );
  const result: unknown = Reflect.apply(module.execute, undefined, args);
  assert.ok(result instanceof Promise);
  const completed: unknown = await result;
  return completed;
};
export const observe = async (module: unknown, edition: number, statuses: readonly number[]) => {
  const requests: ({ edition: number; status: number } | { unexpected: string | undefined })[] = [];
  const server = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== `/previews/${edition}`) {
      requests.push({ unexpected: request.url });
      response.writeHead(404).end();
      return;
    }
    const status = statuses[requests.length] ?? 500;
    requests.push({ edition, status });
    response.writeHead(status, { "Cache-Control": "no-store" }).end(`Preview ${edition}`);
  });
  const port = await listen(server);
  try {
    const origin = `http://127.0.0.1:${port}`;
    const lookup = (key: number) =>
      Effect.tryPromise({
        try: async (signal) => {
          const response = await fetch(`${origin}/previews/${key}`, { signal, cache: "no-store" });
          const text = await response.text();
          if (!response.ok) {
            throw new Error(`Preview GET returned ${response.status}`);
          }
          return text;
        },
        catch: () => unavailable("Preview temporarily unavailable"),
      });
    const result = await runRecipe(module, [`/projects/41/report?edition=0${edition}`, lookup]);
    return { result, requests };
  } finally {
    await shutdown(server);
  }
};

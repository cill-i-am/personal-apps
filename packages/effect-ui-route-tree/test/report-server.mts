import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { Server } from "node:http";
import { Deferred, Effect } from "effect";
import type { Scope } from "effect";
import type { RouteIssue } from "effect-ui-route-tree";
import { tsc } from "../tooling/compiler.mts";

export type ReportServer<Report> = (
  acquire: (id: string) => Effect.Effect<Report, RouteIssue, Scope.Scope>,
) => Server;
export const bounded = async <A,>(promise: Promise<A>, milestone: string) => {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    timeout.reject(new Error(`Timed out waiting for ${milestone}`));
  }, 3000);
  try {
    return await Promise.race([promise, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
};
export const wait = async (gate: Deferred.Deferred<undefined>, milestone: string) => {
  await bounded(Effect.runPromise(Deferred.await(gate)), milestone);
};
export const release = async (gate: Deferred.Deferred<undefined>) =>
  await Effect.runPromise(Deferred.succeed(gate, undefined));
export const listen = async (server: Server) => {
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await bounded(ready, "server listen");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return address.port;
};
export const shutdown = async (server: Server) => {
  const closed = server[Symbol.asyncDispose]();
  server.closeAllConnections();
  await bounded(closed, "server shutdown");
};
export const loadReportServer = <Report,>(
  module: unknown,
  name: "createReportServer" | "createStreamingReportServer",
) => {
  assert.ok(typeof module === "object" && module !== null && Object.hasOwn(module, name));
  const factory: unknown = Reflect.get(module, name);
  assert.ok(typeof factory === "function");
  return (acquire: Parameters<ReportServer<Report>>[0]) => {
    const server: unknown = Reflect.apply(factory, undefined, [acquire]);
    assert.ok(server instanceof Server);
    return server;
  };
};
export const checkRecipe = (dir: string, recipe: string, control: string) => {
  if (process.env.ROUTE_TREE_CHECK_NODE_RECIPE !== "1") {
    return;
  }
  for (const exact of [true, false]) {
    const compiled = spawnSync(
      process.execPath,
      [
        tsc,
        "--ignoreConfig",
        "--noEmit",
        "--strict",
        "--noUncheckedIndexedAccess",
        "--exactOptionalPropertyTypes",
        String(exact),
        "--skipLibCheck",
        "false",
        "--verbatimModuleSyntax",
        "--target",
        "ES2023",
        "--module",
        "NodeNext",
        "--moduleResolution",
        "NodeNext",
        "--types",
        "node",
        recipe,
        control,
      ],
      { cwd: dir, encoding: "utf-8", timeout: 5000 },
    );
    assert.ifError(compiled.error);
    assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
    console.log(
      `Node ${recipe.endsWith("streamed-reports.mts") ? "streaming" : "HTTP"} recipe and control compiled with exactOptionalPropertyTypes=${exact}`,
    );
  }
};

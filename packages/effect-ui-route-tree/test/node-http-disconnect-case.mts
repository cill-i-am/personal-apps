import assert from "node:assert/strict";
import { get } from "node:http";
import { Deferred, Effect } from "effect";

import type { ClientRequest } from "node:http";
import type { ReportServer } from "./report-server.mts";
import { loadReportServer, bounded, wait, release, listen, shutdown } from "./report-server.mts";

export const observeDisconnect = async (
  createReportServer: ReportServer<{ readonly render: Effect.Effect<string> }>,
  phase: "render" | "acquire",
  wired: boolean,
) => {
  const [leaving, remaining]: [string, string] = phase === "render" ? ["A", "B"] : ["C", "D"];
  const controls = new Map(
    [leaving, remaining].map((id) => [
      id,
      {
        entered: Deferred.makeUnsafe<undefined>(),
        permit: Deferred.makeUnsafe<undefined>(),
        released: Deferred.makeUnsafe<undefined>(),
        socketClosed: Promise.withResolvers<{ finished: boolean; headersSent: boolean }>(),
      },
    ]),
  );
  const live = new Set<string>();
  const opened: string[] = [];
  const closed: string[] = [];
  const rendered: string[] = [];
  const clients: ClientRequest[] = [];
  const acquire = (id: string) => {
    const control = controls.get(id);
    assert.ok(control, `Unexpected request ${id}`);
    const hold = Deferred.succeed(control.entered, undefined).pipe(
      Effect.andThen(Deferred.await(control.permit)),
    );
    const render = Effect.sync(() => {
      assert.ok(live.has(id), `Render borrowed a closed report ${id}`);
      rendered.push(id);
      return `Report ${id}`;
    });
    return Effect.acquireRelease(
      Effect.sync(() => {
        assert.ok(!live.has(id));
        opened.push(id);
        live.add(id);
        return { render: phase === "render" ? hold.pipe(Effect.andThen(render)) : render };
      }),
      () =>
        Effect.sync(() => {
          assert.ok(live.delete(id), `Report ${id} released twice`);
          closed.push(id);
        }).pipe(Effect.andThen(Deferred.succeed(control.released, undefined))),
    ).pipe(Effect.tap(() => (phase === "acquire" ? hold : Effect.void)));
  };

  const server = createReportServer(acquire);
  server.on("request", (request, response) => {
    const control = controls.get(request.url?.slice("/reports/".length) ?? "");
    response.once("close", () =>
      control?.socketClosed.resolve({
        finished: response.writableFinished,
        headersSent: response.headersSent,
      }),
    );
  });
  try {
    const port = await listen(server);
    const request = (id: string) => {
      const { promise, resolve } = Promise.withResolvers<
        { status: number | undefined; body: string } | { error: unknown }
      >();
      const client = get(
        { hostname: "127.0.0.1", port, path: `/reports/${id}`, agent: false },
        (response) => {
          response.setEncoding("utf-8");
          let body = "";
          response.on("data", (chunk: string) => {
            body += chunk;
          });
          response.on("end", () => {
            resolve({ status: response.statusCode, body });
          });
          response.on("error", (error) => {
            resolve({ error: "code" in error ? error.code : error.name });
          });
        },
      );
      client.on("error", (error) => {
        resolve({ error: "code" in error ? error.code : error.name });
      });
      clients.push(client);
      return { client, result: promise };
    };

    const first = request(leaving);
    const a = controls.get(leaving);
    assert.ok(a);
    await wait(a.entered, `${leaving} held ${phase}`);
    const second = request(remaining);
    const b = controls.get(remaining);
    assert.ok(b);
    await wait(b.entered, `${remaining} held ${phase}`);
    first.client.destroy();
    const disconnect = await bounded(a.socketClosed.promise, `${leaving} response close`);
    assert.deepEqual(disconnect, { finished: false, headersSent: false });
    assert.deepEqual(await bounded(first.result, `${leaving} client reset`), {
      error: "ECONNRESET",
    });

    if (wired) {
      await wait(a.released, `${leaving} cleanup while work remains held`);
    }
    const releasedWhileHeld = !live.has(leaving);
    const liveAtDisconnect = [...live];
    assert.ok(live.has(remaining), `Concurrent report ${remaining} retired prematurely`);
    assert.deepEqual(opened, [leaving, remaining]);
    assert.deepEqual(closed, wired ? [leaving] : []);
    assert.deepEqual(rendered, []);

    if (!wired) {
      await release(a.permit);
      await wait(a.released, `${leaving} cleanup after permit`);
      assert.deepEqual(
        rendered,
        [leaving],
        "Disconnected work continued when its gate was released",
      );
    }
    await release(b.permit);
    const response = await bounded(second.result, `${remaining} HTTP response`);
    assert.deepEqual(response, { status: 200, body: `Report ${remaining}` });
    assert.deepEqual(await bounded(b.socketClosed.promise, `${remaining} response close`), {
      finished: true,
      headersSent: true,
    });
    assert.deepEqual(closed, [leaving, remaining]);
    assert.deepEqual(rendered, wired ? [remaining] : [leaving, remaining]);
    return {
      phase,
      disconnect,
      releasedWhileHeld,
      liveAtDisconnect,
      opened,
      closed,
      rendered,
      response,
    };
  } finally {
    await Promise.all([...controls.values()].map(async (control) => await release(control.permit)));
    for (const client of clients) {
      client.destroy();
    }
    await shutdown(server);
  }
};

export const fromRecipe = (module: unknown) =>
  loadReportServer<{ readonly render: Effect.Effect<string> }>(module, "createReportServer");
export const assertRetirement = (observed: Awaited<ReturnType<typeof observeDisconnect>>) => {
  assert.equal(observed.releasedWhileHeld, true, "DISCONNECTED_REPORT_SCOPE_STILL_LIVE");
};

import assert from "node:assert/strict";
import { get } from "node:http";
import { Cause, Deferred, Effect, Exit, Stream } from "effect";

import type { ClientRequest, IncomingMessage } from "node:http";
import type { ReportServer } from "./report-server.mts";
import { loadReportServer, bounded, wait, release, listen, shutdown } from "./report-server.mts";

export const observeStreamLifetime = async (
  createServer: ReportServer<{ readonly body: Stream.Stream<string, Error> }>,
  scenario: "disconnect" | "producer-failure" | "early-scope",
) => {
  const ids: readonly [string] | readonly [string, string] =
    scenario === "disconnect" ? ["A", "B"] : [scenario === "producer-failure" ? "C" : "D"];
  const controls = new Map(
    ids.map((id) => [
      id,
      {
        entered: Deferred.makeUnsafe<undefined>(),
        permit: Deferred.makeUnsafe<undefined>(),
        retired: Deferred.makeUnsafe<undefined>(),
        closed: Promise.withResolvers<{
          finished: boolean;
          headersSent: boolean;
          status: number;
        }>(),
      },
    ]),
  );
  const live = new Set<string>();
  const opened: string[] = [];
  const released: string[] = [];
  const exits: [string, "Success" | "Failed" | "Interrupted"][] = [];
  const borrowed: string[] = [];
  const clients: ClientRequest[] = [];
  const acquire = (id: string) => {
    const control = controls.get(id);
    assert.ok(control, `Unexpected report ${id}`);
    const borrowedTail = Effect.gen(function* readTail() {
      yield* Deferred.succeed(control.entered, undefined);
      yield* Deferred.await(control.permit);
      if (!live.has(id)) {
        borrowed.push(`closed:${id}`);
        return yield* Effect.fail(new Error(`Report ${id} already released`));
      }
      borrowed.push(`live:${id}`);
      if (scenario === "producer-failure") {
        return yield* Effect.fail(new Error("Producer failed after first chunk"));
      }
      return `${id}:2\n`;
    }).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (Exit.isSuccess(exit)) {
            exits.push([id, "Success"]);
          } else {
            exits.push([id, Cause.hasInterruptsOnly(exit.cause) ? "Interrupted" : "Failed"]);
          }
        }),
      ),
    );
    return Effect.acquireRelease(
      Effect.sync(() => {
        assert.ok(!live.has(id));
        live.add(id);
        opened.push(id);
        return {
          body: Stream.succeed(`${id}:1\n`).pipe(Stream.concat(Stream.fromEffect(borrowedTail))),
        };
      }),
      () =>
        Effect.sync(() => {
          assert.ok(live.delete(id), `Report ${id} released twice`);
          released.push(id);
        }).pipe(Effect.andThen(Deferred.succeed(control.retired, undefined))),
    );
  };

  const server = createServer(acquire);
  server.on("request", (request, response) => {
    const control = controls.get(request.url?.slice("/reports/".length) ?? "");
    response.once("close", () =>
      control?.closed.resolve({
        headersSent: response.headersSent,
        finished: response.writableFinished,
        status: response.statusCode,
      }),
    );
  });
  try {
    const port = await listen(server);
    const request = async (id: string) => {
      const firstLine = Promise.withResolvers<{ response: IncomingMessage; body: string }>();
      const done = Promise.withResolvers<
        { status: number | undefined; body: string; complete: boolean } | { error: unknown }
      >();
      const client = get(
        { hostname: "127.0.0.1", port, path: `/reports/${id}`, agent: false },
        (response) => {
          response.setEncoding("utf-8");
          let body = "";
          response.on("data", (chunk: string) => {
            body += chunk;
            if (body.includes("\n")) {
              firstLine.resolve({ response, body });
            }
          });
          response.on("error", firstLine.reject);
          response.on("close", () => {
            done.resolve({ status: response.statusCode, body, complete: response.complete });
          });
        },
      );
      client.on("error", (error) => {
        firstLine.reject(error);
        done.resolve({ error: "code" in error ? error.code : error.name });
      });
      clients.push(client);
      const received = await bounded(firstLine.promise, `${id} first HTTP line`);
      const control = controls.get(id);
      assert.ok(control);
      assert.equal(received.response.statusCode, 200);
      assert.equal(received.response.headers["content-type"], "text/plain; charset=utf-8");
      assert.equal(received.body, `${id}:1\n`);
      await wait(control.entered, `${id} held producer`);
      return { ...received, control, done: done.promise };
    };

    const first = await request(ids[0]);
    const second = ids.length === 2 ? await request(ids[1]) : undefined;
    const liveAfterFirst = [...live];
    let remaining;
    if (second) {
      assert.deepEqual(liveAfterFirst, ids);
      first.response.destroy();
      await wait(first.control.retired, "A releases while its tail is held");
      assert.equal(await Effect.runPromise(Deferred.isDone(first.control.permit)), false);
      assert.deepEqual(exits, [["A", "Interrupted"]]);
      assert.deepEqual(released, ["A"]);
      assert.deepEqual([...live], ["B"]);
      await release(second.control.permit);
      remaining = await bounded(second.done, "B reaches EOF");
      assert.deepEqual(remaining, { status: 200, body: "B:1\nB:2\n", complete: true });
      assert.deepEqual(await bounded(second.control.closed.promise, "B response finished"), {
        headersSent: true,
        finished: true,
        status: 200,
      });
      await wait(second.control.retired, "B releases at EOF");
    } else {
      await release(first.control.permit);
      await wait(first.control.retired, `${ids[0]} resource release`);
    }

    const partial = await bounded(first.done, `${ids[0]} partial response closed`);
    assert.deepEqual(partial, { status: 200, body: `${ids[0]}:1\n`, complete: false });
    const close = await bounded(first.control.closed.promise, `${ids[0]} server close`);
    assert.deepEqual(close, { headersSent: true, finished: false, status: 200 });
    assert.deepEqual(opened, ids);
    assert.deepEqual(released, ids);
    assert.equal(live.size, 0);
    return {
      scenario,
      liveAfterFirst,
      partial,
      remaining,
      close,
      opened,
      released,
      exits,
      borrowed,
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
  loadReportServer<{ readonly body: Stream.Stream<string, Error> }>(
    module,
    "createStreamingReportServer",
  );
export const aliveAtFirst = (
  result: Awaited<ReturnType<typeof observeStreamLifetime>>,
  ids: readonly string[],
) => {
  assert.deepEqual(result.liveAfterFirst, ids, "LAZY_REPORT_RELEASED_BEFORE_BODY_FINISHED");
};

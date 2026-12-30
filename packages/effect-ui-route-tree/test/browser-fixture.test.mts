import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { consumerPeers, withFixture } from "./browser-harness.mts";

await test("fixture closes each acquired resource on setup, visit and teardown failures", async (t) => {
  const exercise = async (stage: string) => {
    const server = createServer();
    t.after(() => {
      if (server.listening) {
        server.close();
      }
    });
    let closes = 0;
    const check = async (step: string) => {
      if (step === stage) {
        await Promise.reject(new Error(stage));
      }
    };
    const browser = {
      async newContext() {
        await check("context");
        return {
          async newPage() {
            await check("page");
          },
          async close() {
            closes += 1;
            await check("close");
          },
        };
      },
    };
    await assert.rejects(
      withFixture(server, browser, {}, async () => {
        await check("visit");
      }),
      { message: stage },
    );
    assert.equal(server.listening, false);
    assert.equal(closes, stage === "context" ? 0 : 1);
  };
  await exercise("context");
  await exercise("page");
  await exercise("visit");
  await exercise("close");
});

await test("consumer bundle rejects a second peer inside the linked checkout", () => {
  const inputs = {
    "node_modules/effect-ui-route-tree/dist/effect-ui.js": {},
    "node_modules/effect/index.js": {},
    "node_modules/@effect/ui/index.js": {},
  };
  const plugin = consumerPeers(import.meta.dirname);
  type Builder = Parameters<typeof plugin.setup>[0];
  const validators: Parameters<Builder["onEnd"]>[0][] = [];
  const resolvers: Parameters<Builder["onResolve"]>[1][] = [];
  plugin.setup({
    onResolve({ filter }, handler) {
      assert.ok(filter.test("effect"));
      assert.ok(filter.test("@effect/ui/html"));
      assert.equal(filter.test("effect-other"), false);
      resolvers.push(handler);
    },
    resolve(path, options) {
      return { path, ...options };
    },
    onEnd(fn) {
      validators.push(fn);
    },
  });
  const [validate] = validators;
  const [resolve] = resolvers;
  assert.ok(validate);
  assert.ok(resolve);
  assert.deepEqual(resolve({ path: "effect", kind: "import-statement" }), {
    path: "effect",
    kind: "import-statement",
    resolveDir: import.meta.dirname,
    pluginData: { consumerPeer: true },
  });
  assert.equal(
    resolve({ path: "effect", kind: "import-statement", pluginData: { consumerPeer: true } }),
    undefined,
  );
  validate({ errors: [], metafile: { inputs } });
  for (const name of ["effect", "@effect/ui"]) {
    const nested = {
      ...inputs,
      [`node_modules/effect-ui-route-tree/node_modules/${name}/index.js`]: {},
    };
    assert.throws(() => {
      validate({ errors: [], metafile: { inputs: nested } });
    }, /Unexpected second instance/u);
  }
});

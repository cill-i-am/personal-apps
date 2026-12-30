import assert from "node:assert/strict";

import type { Server } from "node:http";
import { listen, shutdown } from "./report-server.mts";

interface Input {
  path: string;
  kind: string;
  pluginData?: { consumerPeer?: boolean };
}
interface End {
  errors: readonly unknown[];
  metafile?: { inputs: Record<string, unknown> };
}
type ResolveOptions = Pick<Input, "kind" | "pluginData"> & { resolveDir: string };
interface Builder {
  onResolve: (options: { filter: RegExp }, handler: (input: Input) => unknown) => unknown;
  resolve: (path: string, options: ResolveOptions) => unknown;
  onEnd: (handler: (result: End) => undefined) => unknown;
}
export const consumerPeers = (resolveDir: string) => ({
  name: "consumer-peers",
  setup(builder: Builder) {
    builder.onResolve({ filter: /^(?:effect|@effect\/ui)(?:\/|$)/u }, (args) =>
      args.pluginData?.consumerPeer === true
        ? undefined
        : builder.resolve(args.path, {
            kind: args.kind,
            resolveDir,
            pluginData: { consumerPeer: true },
          }),
    );
    builder.onEnd(({ errors, metafile }) => {
      if (errors.length !== 0) {
        return;
      }
      assert.ok(metafile);
      const paths = Object.keys(metafile.inputs);
      assert.ok(paths.includes("node_modules/effect-ui-route-tree/dist/effect-ui.js"));
      for (const name of ["effect", "@effect/ui"]) {
        const inputs = paths.filter((path) => path.includes(`node_modules/${name}/`));
        assert.ok(
          inputs.length > 0 && inputs.every((path) => path.startsWith(`node_modules/${name}/`)),
          `Unexpected second instance of ${name}`,
        );
      }
    });
  },
});

interface Browser<Options, Page> {
  newContext: (
    options: Options,
  ) => Promise<{ newPage: () => Promise<Page>; close: () => Promise<unknown> }>;
}
export const withFixture = async <Options, Page, A>(
  server: Server,
  browser: Browser<Options, Page>,
  options: Options,
  visit: (page: Page, origin: string) => A,
) => {
  const port = await listen(server);
  try {
    const context = await browser.newContext(options);
    try {
      return await visit(await context.newPage(), `http://127.0.0.1:${port}`);
    } finally {
      await context.close();
    }
  } finally {
    await shutdown(server);
  }
};

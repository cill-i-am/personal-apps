import { createServer } from "node:http";
import { once } from "node:events";
import type { TestContext } from "node:test";
import type { Browser } from "playwright";
import { html } from "./dist/resource.ts";

export const openBoard = async (browser: Browser, t: TestContext, path?: string) => {
  const page = await browser.newPage({ timezoneId: "UTC" });
  t.after(async () => {
    await page.close();
  });
  page.setDefaultTimeout(5000);
  const direct = path !== undefined;
  let url = "";
  const server = createServer((req, res) => {
    if (req.url === "/data" || req.url === "/data/mail") {
      ({ url } = req);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    if (req.url !== (path ?? "/")) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      direct ? `<div data-direct></div>${html}` : '<iframe sandbox="allow-scripts"></iframe>',
    );
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Missing test port");
  }
  await page.goto(`http://127.0.0.1:${address.port}${path ?? "/"}`);
  if (!direct) {
    await page.evaluate((source) => {
      const frame = document.querySelector("iframe");
      if (!frame) {
        throw new Error("Missing MCP frame");
      }
      addEventListener("message", (event: MessageEvent<unknown>) => {
        const packet = event.data;
        if (
          event.source !== frame.contentWindow ||
          typeof packet !== "object" ||
          packet === null ||
          !("method" in packet)
        ) {
          return;
        }
        if (packet.method === "ui/notifications/initialized") {
          frame.dataset.ready = "yes";
          return;
        }
        if (!("id" in packet) || typeof packet.id !== "number") {
          return;
        }
        if (packet.method === "tools/call") {
          frame.dataset.pending = String(packet.id);
          return;
        }
        if (
          packet.method === "ui/initialize" &&
          "params" in packet &&
          typeof packet.params === "object" &&
          packet.params !== null &&
          "protocolVersion" in packet.params
        ) {
          frame.contentWindow?.postMessage(
            {
              jsonrpc: "2.0",
              id: packet.id,
              result: {
                protocolVersion: packet.params.protocolVersion,
                hostInfo: { name: "fixture", version: "1" },
                hostCapabilities: { serverTools: {} },
                hostContext: { theme: "light", displayMode: "inline" },
              },
            },
            "*",
          );
        }
      });
      frame.srcdoc = source;
    }, html);
    await page.locator("iframe[data-ready]").waitFor();
  }
  const host = direct ? page : page.frameLocator("iframe");
  const root = host.locator("#app");
  await root.evaluate((node) => {
    const changes = new MutationObserver((records) => {
      for (const record of records) {
        for (const item of record.addedNodes) {
          if (item instanceof HTMLElement && item.tagName === "MAIN") {
            node.dataset.mounts = String(Number(node.dataset.mounts ?? 0) + 1);
          }
        }
      }
    });
    changes.observe(node, { childList: true, subtree: true });
  });
  const settle = async () => {
    await root.evaluate(async () => {
      const done = Promise.withResolvers<number>();
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          done.resolve(1);
        });
      });
      await done.promise;
    });
  };
  await settle();
  const publish = async (...batch: unknown[]) => {
    await page.evaluate((values) => {
      const target = document.querySelector("iframe")?.contentWindow;
      if (!target) {
        throw new Error("Missing frame");
      }
      for (const structuredContent of values) {
        target.postMessage(
          {
            jsonrpc: "2.0",
            method: "ui/notifications/tool-result",
            params: { structuredContent, content: [] },
          },
          "*",
        );
      }
    }, batch);
    await settle();
  };
  const respond = async (result: unknown) => {
    await page.locator("iframe[data-pending]").evaluate((node, payload) => {
      if (!(node instanceof HTMLIFrameElement)) {
        throw new TypeError("Missing pending call");
      }
      node.contentWindow?.postMessage(
        { jsonrpc: "2.0", id: Number(node.dataset.pending), result: payload },
        "*",
      );
      delete node.dataset.pending;
    }, result);
    await settle();
  };
  return {
    url,
    publish,
    respond,
    text: async () => (await root.textContent()) ?? "",
    mounts: async () => await root.evaluate((node) => Number(node.dataset.mounts)),
    click: async (label: string) => {
      await host.getByRole("button").filter({ hasText: label }).first().click();
      await settle();
    },
  };
};

declare global {
  interface Window {
    call?: (params: object) => Promise<unknown>;
  }
}
export const mountSmoke = ({ source, data }: { source: string; data: unknown }) => {
  const frame = document.querySelector("iframe");
  if (!frame) {
    throw new Error("Missing MCP frame");
  }
  const send = (payload: object) =>
    frame.contentWindow?.postMessage({ jsonrpc: "2.0", ...payload }, "*");
  addEventListener("message", (event: MessageEvent<unknown>) => {
    const message = event.data;
    if (
      event.source !== frame.contentWindow ||
      typeof message !== "object" ||
      message === null ||
      !("method" in message)
    ) {
      return;
    }
    if (message.method === "ui/notifications/initialized") {
      send({ method: "ui/notifications/tool-result", params: data });
      return;
    }
    if (
      !("id" in message) ||
      !("params" in message) ||
      typeof message.params !== "object" ||
      message.params === null
    ) {
      return;
    }
    const { id, params } = message;
    if (message.method === "ui/initialize" && "protocolVersion" in params) {
      send({
        id,
        result: {
          protocolVersion: params.protocolVersion,
          hostInfo: { name: "lab", version: "1" },
          hostCapabilities: { serverTools: {} },
          hostContext: { theme: "light", displayMode: "inline" },
        },
      });
    }
    if (message.method === "tools/call" && "name" in params) {
      if (params.name === "list_parcels") {
        send({ id, result: { isError: true, content: [] } });
        return;
      }
      if (!("call" in window) || typeof window.call !== "function") {
        throw new Error("Missing test bridge");
      }
      window
        .call(params)
        .then((result) => send({ id, result }))
        .catch(() => {
          send({ id, error: { code: -32_603, message: "Fixture call failed" } });
        });
    }
  });
  frame.srcdoc = source;
};

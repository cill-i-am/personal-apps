import type { BrowserOutcome } from "./observation.ts";
import { browserCapture, beginBrowser } from "./observation.ts";
import { App } from "@modelcontextprotocol/ext-apps";

export const direct = !!document.querySelector("[data-direct]");
export const demo = direct && location.pathname === "/mail";
const app = new App({ name: "Parcel tracker", version: "1.0.0" });
export const request = async <T>(name: string, key: string, decode: (value: unknown) => T) => {
  const finish = beginBrowser(direct ? "direct" : "tool", browserCapture);
  let outcome: BrowserOutcome = "transport_failed";
  try {
    let value: unknown;
    if (direct) {
      const r = await fetch(demo ? "/data/mail" : "/data", { cache: "no-store" });
      if (r.status === 401) {
        location.replace("/");
      }
      if (!r.ok) {
        outcome = "http_failed";
        throw new Error("Unavailable");
      }
      outcome = "body_failed";
      value = await r.json();
    } else {
      const result = await app.callServerTool({ name, arguments: key ? { key } : {} });
      if (result.isError === true) {
        outcome = "tool_failed";
        throw new TypeError("Unavailable");
      }
      value = result.structuredContent;
    }
    outcome = "invalid_board";
    const data = decode(value);
    outcome = "validated";
    return data;
  } finally {
    finish?.(outcome);
  }
};
export const start = async <T>(
  decode: (value: unknown) => T,
  show: (value: T) => void,
  invalid: () => void,
) => {
  if (direct) {
    show(await request("list_parcels", "", decode));
    return;
  }
  app.addEventListener("toolresult", (r) => {
    const finish = beginBrowser("push", browserCapture);
    let data: T;
    try {
      data = decode(r.structuredContent);
    } catch {
      finish?.(r.isError === true ? "tool_failed" : "invalid_board");
      invalid();
      return;
    }
    finish?.(r.isError === true ? "tool_failed" : "validated");
    show(data);
  });
  app.addEventListener("hostcontextchanged", (ctx) => {
    if (ctx.theme) {
      document.documentElement.dataset.theme = ctx.theme;
    }
  });
  await app.connect();
  document.documentElement.dataset.theme = app.getHostContext()?.theme ?? "light";
};

import { App } from "@modelcontextprotocol/ext-apps";

export const direct = !!document.querySelector("[data-direct]");
export const demo = direct && location.pathname === "/mail";
const app = new App({ name: "Parcel tracker", version: "1.0.0" });
export const request = async (name: string, key: string) => {
  if (direct) {
    const r = await fetch(demo ? "/data/mail" : "/data", { cache: "no-store" });
    if (r.status === 401) {
      location.replace("/");
    }
    if (!r.ok) {
      throw new Error("Unavailable");
    }
    const body: unknown = await r.json();
    return body;
  }
  const result = await app.callServerTool({
    name,
    arguments: key ? { key } : {},
  });
  if (result.isError === true) {
    throw new TypeError("Unavailable");
  }
  return result.structuredContent;
};
export const start = async (show: (value: unknown) => void) => {
  if (direct) {
    show(await request("list_parcels", ""));
    return;
  }
  app.addEventListener("toolresult", (r) => {
    show(r.structuredContent);
  });
  app.addEventListener("hostcontextchanged", (ctx) => {
    if (ctx.theme) {
      document.documentElement.dataset.theme = ctx.theme;
    }
  });
  await app.connect();
  document.documentElement.dataset.theme = app.getHostContext()?.theme ?? "light";
};

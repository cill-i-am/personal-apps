import assert from "node:assert/strict";
import { session } from "./host.ts";
import { build } from "./app/index.ts";
import type { Brand, Rules } from "./app/mail.ts";

const brands: Brand[] = ["IKEA", "Harry Corry", "Amazon", "Scatter Box", "DPD", "An Post"];
export const rules: Rules = new Map(brands.map((b, i) => [`test${i}@example.invalid`, b]));
export const order = "Order #DEMO-100";

export const now = Date.now() - 300_000;

export const message = (id: string, brand: number, title: string, body = order, time = now) => ({
  id,
  internalDate: String(time),
  payload: {
    mimeType: "text/plain",
    headers: [
      { name: "From", value: `Demo <test${brand}@example.invalid>` },
      {
        name: "Authentication-Results",
        value: "mx.google.com; dmarc=pass header.from=example.invalid",
      },
      { name: "Subject", value: title },
    ],
    body: { data: Buffer.from(body).toString("base64url") },
  },
});
export const mock = () => {
  const box = new Map<string, ReturnType<typeof message>>();

  const queries: string[] = [];
  let fail = false;
  const call = session(
    [],
    build(rules, () => async (url) => {
      const u = new URL(url);
      assert.equal(u.host, "mail.example.invalid");
      if (u.pathname.endsWith("/messages")) {
        const q = u.searchParams.get("q");
        assert.ok(q !== null && q.length > 0);
        assert.match(q, /^after:\d+ before:\d+ /u);
        assert.doesNotMatch(q, /inbox|unread/iu);
        queries.push(q);
        const page = Number((u.searchParams.get("pageToken") ?? "") || 0);
        if (page && fail) {
          throw new Error("page failure");
        }
        const ids = [...box.keys()].toReversed();
        return {
          messages: ids.slice(page, page + 1).map((id) => ({ id })),
          nextPageToken: page + 1 < ids.length ? String(page + 1) : undefined,
        };
      }
      return await Promise.resolve(box.get(u.pathname.split("/").at(-1) ?? ""));
    }),
  );
  const run = async (name = "sync_parcel_mail", args = {}) => {
    const result = await call(name, args, true);
    assert.ok(result.ok, JSON.stringify(result));
    return result.value;
  };
  const rows = async () => {
    const result = await run("list_parcels", { status: "all" });
    assert.ok(result.parcels);
    return result.parcels;
  };
  return {
    run,
    call,
    rows,
    queries,
    put: (...msgs: ReturnType<typeof message>[]) => {
      for (const m of msgs) {
        box.set(m.id, m);
      }
    },
    fail: (b = false) => {
      fail = b;
    },
  };
};
export const single = (m: ReturnType<typeof message>) => async (url: string) =>
  await Promise.resolve(
    new URL(url).pathname.endsWith("/messages") ? { messages: [{ id: m.id }] } : m,
  );

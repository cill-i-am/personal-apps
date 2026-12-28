import { inSequence } from "./test-sequence.ts";
import { scripts, signInForm, signOutForm } from "./auth.fixture.ts";
import { memberLedger, boardSchema } from "./ledger.fixture.mjs";
import { z } from "zod";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { page } from "./identity.ts";
import { keys } from "./keys.ts";
import { runDemo, sandbox } from "./sandbox.ts";
import { Store } from "./store.ts";

const resource = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./dist/resource.ts") {
      return {
        shortCircuit: true,
        url: 'data:text/javascript,export const html="<div id=app></div>"',
      };
    }
    return next(specifier, context);
  },
});
const { web } = await import("./web.ts").finally(() => {
  resource.deregister();
});

const env = {
  ORIGIN: "https://fixture.invalid",
  DB: {
    prepare: () => ({
      bind: (id) => ({ first: () => id === "member" && { tenant: "home" } }),
    }),
  },
};

await Promise.all(
  Array.from(
    [
      ["/sign-in", ""],
      ["/consent", ""],
      ["/consent", "no"],
    ],
    async ([path, submitter]) => {
      await test(`${path + ((submitter ?? "") ? " deny" : "")} handles errors and retries`, async () => {
        const { context, location, output, result, email, submit, click } = signInForm(
          path,
          submitter,
        );
        for (const script of await scripts(page(path))) {
          runInNewContext(script, context);
        }
        if (path === "/sign-in") {
          await click();
          assert.match(result.textContent, /Passkey unavailable/u);
        }
        const previous = result.textContent;
        const unavailable = new Response("<html>", { status: 503 });
        await inSequence(
          [
            () => Response.json({}, { status: path === "/sign-in" ? 401 : 403 }),
            async () => {
              await Promise.reject(new Error("offline"));
            },
            () => unavailable,
            () => new Response("broken"),
          ],
          async (failure) => {
            output.textContent = "";
            context.fetch = failure;
            await submit();
            assert.equal(result.textContent, previous);
            assert.match(output.textContent, /try again/iu);
            assert.equal(location.href, undefined);
          },
        );
        assert.equal(unavailable.bodyUsed, false);
        context.fetch = (url, init) => {
          const { body: raw } = z.object({ body: z.string() }).parse(init);
          const body = z.looseObject({ email: z.string().optional() }).parse(JSON.parse(raw));
          if (path === "/consent") {
            assert.deepEqual(body, {
              accept: submitter !== "no",
              oauth_query: "client_id=reader",
            });
          } else {
            assert.equal(body.email, email);
          }
          return Response.json({ url: "/callback" });
        };
        await submit();
        assert.equal(
          location.href,
          path === "/sign-in" ? "/api/auth/oauth2/authorize?client_id=reader" : "/callback",
        );
        if (path === "/sign-in") {
          location.search = "";
          await submit();
          assert.equal(location.href, "/");
        }
      });
    },
  ),
);

await Promise.all(
  Array.from([Number.NaN, -3_600_000, 0, 1000, 600_000, 600_001], async (age) => {
    await test(`registration session age ${age}`, async (t) => {
      const now = Date.now();
      t.mock.method(Date, "now", () => now);
      const user = { id: "member" };
      const session = { user, session: { createdAt: new Date(now - age) } };
      const verify = keys(env).options.registration.afterVerification;
      const result = verify({ ctx: { context: { session } }, user });
      await (age >= 0 && age <= 600_000 ? result : assert.rejects(result, /Fresh sign-in/u));
    });
  }),
);

await test("pairing and signed-in enrollment offer registration, approval works once", async () => {
  const approvals = new Set();
  const fixture = {
    ...env,
    AUTH_SECRET: "fixture",
    DB: {
      prepare: (sql) => ({
        bind: (nonce) => ({
          first: () =>
            z.string().parse(sql).startsWith("DELETE")
              ? approvals.delete(nonce)
              : approvals.has(nonce),
        }),
      }),
    },
  };
  const pair = await web(fixture, "/pair");
  const html = await pair.text();
  const member = await web(env, "/", "member");
  for (const body of [html, await member.text()]) {
    assert.match(
      body,
      /<button type="button" id="key" data-add="yes">Add passkey<\/button><output id="result" role="status">/u,
    );
  }
  const ctx = {
    headers: new Headers({
      cookie: pair.headers.get("set-cookie").split(";")[0],
    }),
    context: {},
  };
  const hooks = z.object({
    resolveUser: z.function({
      input: [z.object({ ctx: z.unknown() })],
      output: z.promise(z.looseObject({ id: z.string() })),
    }),
    afterVerification: z.function({
      input: [z.object({ ctx: z.unknown(), user: z.unknown() })],
      output: z.promise(z.unknown()),
    }),
  });
  const { resolveUser, afterVerification } = hooks.parse(keys(fixture).options.registration);
  await assert.rejects(resolveUser({ ctx }), /device approval/u);
  const id = /<code>(?<id>[a-f0-9]{32})<\/code>/u.exec(html)?.groups?.id;
  assert.ok(typeof id === "string");
  approvals.add(`key:${createHash("sha256").update(id).digest("hex")}`);
  const user = await resolveUser({ ctx });
  assert.equal(user.id, "preview-owner");
  await afterVerification({ ctx, user });
  await assert.rejects(afterVerification({ ctx, user }), /device approval/u);
});

await test("sign-out reports abort and 503, then redirects on success", async () => {
  const html = await web(env, "/", "member");
  const scriptsResult = await scripts(html.clone());
  const script = scriptsResult.find((s) => s.includes("sign-out"));
  const { context, location, status, click } = signOutForm();
  runInNewContext(script, context);
  await inSequence(
    [
      async () => {
        await Promise.reject(new DOMException("abort", "AbortError"));
      },
      () => new Response(null, { status: 503 }),
    ],
    async (fetch) => {
      status.textContent = "";
      context.fetch = fetch;
      await click();
      assert.match(status.textContent, /try again/iu);
      assert.equal(location.href, undefined);
    },
  );
  assert.match(await html.text(), /<output id="exit-status" role="status">/u);
  context.fetch = () => Response.json({});
  await click();
  assert.equal(location.href, "/");
});

await test("cold and warm demo, personal isolation and unauthorized access", async (t) => {
  const fixture = memberLedger(t, web);
  const { mail } = fixture;
  const webResult = await web(fixture, "/data/mail");
  assert.equal(webResult.status, 401);
  assert.equal(fixture.reads(), 0);
  const cold = await mail();
  assert.equal(cold.parcels.length, 2);
  const personal = await web(fixture, "/data", "member");
  assert.deepEqual(boardSchema.parse(await personal.json()).parcels, []);
  const reads = fixture.reads();
  assert.deepEqual(await mail(), cold);
  assert.equal(fixture.reads() - reads, 1);
});
await test("failed final save retries the frozen window and survives cron replay", async (t) => {
  const fixture = memberLedger(t, web);
  const { db, mail } = fixture;
  db.exec(
    "CREATE TRIGGER fail_final BEFORE UPDATE ON ledger WHEN NEW.version=2 BEGIN SELECT RAISE(ABORT,'final save'); END;",
  );
  await assert.rejects(mail(), { _tag: "StorageFailure" });
  db.exec("DROP TRIGGER fail_final");
  const { book, version } = await new Store(fixture, sandbox).load();
  assert.equal(version, 1);
  const frozen = book.state.end;
  assert.ok(typeof frozen === "number" && frozen > 0);
  const now = (frozen + 60) * 1000;
  t.mock.method(Date, "now", () => now);
  const board = await mail();
  assert.equal(board.through, frozen);
  assert.equal(board.parcels.find((p) => p.merchant === "IKEA").events.length, 3);
  await runDemo(fixture);
  const mailResult = await mail();
  assert.deepEqual(mailResult.parcels, board.parcels);
});
await test("concurrent cold requests and cron converge without duplicate events", async (t) => {
  const fixture = memberLedger(t, web);
  const { mail } = fixture;
  const results = await Promise.allSettled([mail(), mail(), runDemo(fixture)]);
  for (const r of results) {
    if (r.status === "rejected") {
      assert.ok(r.reason instanceof Error && "_tag" in r.reason && r.reason._tag === "Conflict");
    }
  }
  const board = await mail();
  assert.equal(board.parcels.length, 2);
  assert.equal(board.parcels.find((p) => p.merchant === "IKEA").events.length, 3);
});

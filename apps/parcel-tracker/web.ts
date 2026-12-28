import { pairing, addButton, buttons, actions } from "./keys.ts";
import { html } from "./dist/resource.ts";
import { Store, present } from "./store.ts";
import type { Env } from "./store.ts";
import { sandbox, runDemo, checked } from "./sandbox.ts";

const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
export const screen = (body: string) => {
  const nonce = crypto.randomUUID();
  return new Response(body.replaceAll("<script>", `<script nonce="${nonce}">`), {
    headers: {
      ...headers,
      "Content-Type": "text/html;charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${
        nonce
      }'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    },
  });
};
export const web = async (env: Env, path: string, subject?: string) => {
  if (path === "/pair") {
    const seed = `${Math.floor(Date.now() / 1000)}.${crypto
      .randomUUID()
      .replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
    const r = screen(
      `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{background:#edf4ef;color:#143e36;font:16px/1.6 system-ui;margin:10vh auto;max-width:24rem;padding:18px}code{user-select:all;overflow-wrap:anywhere}button{display:block;margin:20px 0;padding:14px;border:none;background:#075f50;color:white;border-radius:14px;font:inherit}</style><h1>Pair this device</h1>Send only this public ID from your own device to Navi. Keep this tab open. After approval, add your passkey within ten minutes.<p><code>${await pairing(seed, env)}</code></p>${addButton + actions}`,
    );
    r.headers.set(
      "Set-Cookie",
      `__Host-pair=${seed}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Strict`,
    );
    return r;
  }
  const data = path.startsWith("/data");
  const member =
    subject !== undefined && subject !== ""
      ? await env.DB.prepare("SELECT tenant FROM members WHERE subject=?")
          .bind(subject)
          .first<{ tenant: string }>()
      : null;
  if (!member) {
    return data
      ? new Response(null, { status: 401, headers })
      : screen(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Parcel Tracker</title>
 <style>body{background:#edf4ef;color:#143e36;font:16px/1.5 system-ui;margin:0;padding:12vh 6vw}main{max-width:370px;margin:auto}small{letter-spacing:.14em;font-weight:700}h1{font-size:42px;letter-spacing:-2px;margin:12px 0}form{background:white;border:1px solid #d0ded7;border-radius:22px;padding:24px;margin:24px 0}input,button{display:block;box-sizing:border-box;width:100%;border-radius:12px;padding:13px;margin:6px 0 16px;border:1px solid #bbcfc6;font:inherit}button{background:#075f50;color:white;font-weight:bold;cursor:pointer}output{color:#983600}</style>
 <main><small>PARCEL TRACKER / PREVIEW</small><h1>Your parcels</h1>Follow deliveries, returns and refunds in one place.
 ${buttons + actions}<p><a href="/pair">Set up your first passkey</a></p><details><summary>Recover with password</summary><form><label>Preview account<input type=email required autocomplete=username value="owner@example.invalid"></label><label>Password<input required type=password autocomplete=current-password></label>
 <button>Sign in</button><output role=status></output></form></details><p>Sample parcels only. No access to your inbox.</p></main>
 <script>const f=document.querySelector("form");f.onsubmit=async e=>{e.preventDefault();f[2].disabled=true;try{const r=await fetch("/api/auth/sign-in/email",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email:f[0].value,password:f[1].value})});if(r.ok){location.replace("/");return}throw Error()}catch{f[2].disabled=false;f.querySelector("output").textContent="Could not sign in. Check your details and try again."}}</script>`);
  }
  const demo = path.endsWith("/mail");
  if (data) {
    const store = new Store(env, demo ? sandbox : member.tenant);
    let { book } = await store.load();
    if (demo && book.state.through === undefined) {
      await runDemo(env);
      ({ book } = await store.load());
    }
    const board = present(book);
    const candidates = await Promise.all(
      board.candidates.map(async (c) => ({
        ...c,
        verified: demo && (await checked(c.name)),
      })),
    );
    return Response.json({ ...board, candidates, canReview: false }, { headers });
  }
  return screen(
    html.replace(
      "<div id=app>",
      `<title>Parcel Tracker</title><div class="bar" data-direct><a href="/" aria-current="${!demo}">My parcels</a><a href="/mail" aria-current="${demo}">Mail demo</a>${addButton + actions}<button id="exit">Sign out</button><output id="exit-status" role="status"></output></div><script>
 window.addEventListener("pageshow",e=>{if(e.persisted)location.reload()});
 document.getElementById("exit").onclick=async()=>{try{const r=await fetch("/api/auth/sign-out",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});if(!r.ok)throw Error();location.replace("/")}
 catch{document.getElementById("exit-status").textContent="Sign-out failed. Please try again."}};
 </script><div id=app>`,
    ),
  );
};

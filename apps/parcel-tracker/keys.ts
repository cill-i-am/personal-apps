import { passkey } from "@better-auth/passkey";
import { APIError, getSessionFromCtx } from "better-auth/api";
import type { Data } from "effect";
import type { Env } from "./store.ts";

const encoder = new TextEncoder();
const hex = (b: ArrayBuffer) =>
  Array.from(new Uint8Array(b), (v) => v.toString(16).padStart(2, "0")).join("");
export const pairing = async (seed: string, e: Env) => {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(e.AUTH_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(`passkey-v1:${seed}`))).slice(
    0,
    32,
  );
};
const reject: () => never = () => {
  throw new APIError("FORBIDDEN", {
    message: "Fresh sign-in or device approval required",
  });
};
type Registration = Data.TaggedEnum<{
  Inspect: object;
  Consume: { subject: string };
  Member: { subject: string };
  Denied: object;
}>;
const verified: (
  subject: string,
  session: { owner: string; age: number } | null,
) => Exclude<Registration, { _tag: "Inspect" }> = (subject, session) => {
  if (!session) {
    return { _tag: "Consume", subject };
  }
  const { owner, age } = session;
  return owner === subject && Number.isFinite(age) && age >= 0 && age <= 600_000
    ? { _tag: "Member", subject }
    : { _tag: "Denied" };
};
const invited = async (
  e: Env,
  headers: Headers | undefined,
  action: Extract<Registration, { _tag: "Inspect" | "Consume" }>,
) => {
  const seed = headers
    ?.get("Cookie")
    ?.split(/;\s*/u)
    .find((v) => v.startsWith("__Host-pair="))
    ?.slice(12);
  if (seed === undefined || !/^\d{10}\.[a-f0-9]{64}$/u.test(seed)) {
    return reject();
  }
  const age = Date.now() / 1000 - Number(seed.slice(0, 10));
  if (age < 0 || age >= 600) {
    return reject();
  }
  const id = await pairing(seed, e);
  const hash = hex(await crypto.subtle.digest("SHA-256", encoder.encode(id)));
  const where =
    " FROM consent WHERE nonce=? AND expires>unixepoch() AND expires<=unixepoch()+600 AND tenant='home' AND EXISTS(SELECT 1 FROM members WHERE subject='preview-owner' AND role='reader' AND tenant='home') AND NOT EXISTS(SELECT 1 FROM passkey WHERE userId='preview-owner')";
  if (
    !(await e.DB.prepare(
      action._tag === "Consume" ? `DELETE${where} RETURNING tenant` : `SELECT 1${where}`,
    )
      .bind(`key:${hash}`)
      .first())
  ) {
    return reject();
  }
  if (action._tag === "Consume" && action.subject !== "preview-owner") {
    return reject();
  }
  return {
    id: "preview-owner",
    name: "Parcel Tracker",
    displayName: "Preview owner",
  };
};
export const keys = (e: Env) =>
  passkey({
    rpID: new URL(e.ORIGIN).hostname,
    rpName: "Parcel Tracker",
    origin: e.ORIGIN,
    authenticatorSelection: {
      residentKey: "required",
      userVerification: "required",
    },
    registration: {
      requireSession: false,
      resolveUser: async ({ ctx }) => await invited(e, ctx.headers, { _tag: "Inspect" }),
      afterVerification: async ({ ctx, user }) => {
        const s = await getSessionFromCtx(ctx);
        const plan = verified(
          user.id,
          s
            ? { owner: s.user.id, age: Date.now() - new Date(s.session.createdAt).getTime() }
            : null,
        );
        if (plan._tag === "Denied") {
          reject();
        }
        if (plan._tag === "Consume") {
          await invited(e, ctx.headers, plan);
          return;
        }
        if (
          !(await e.DB.prepare("SELECT 1 FROM members WHERE subject=?").bind(plan.subject).first())
        ) {
          reject();
        }
      },
    },
  });
export const buttons = `<button type="button" id="key">Sign in with a passkey</button><output id="result" role="status"></output>`;
export const actions = `<script>
document.getElementById("key").onclick=async function(){
 const out=document.getElementById("result"),register=this.dataset.add==="yes";
 this.disabled=true;
 try{
 const root="/api/auth/passkey/";
 const res=await fetch(root+"generate-"+(register?"register":"authenticate")+"-options",{cache:"no-store"});
 if(!res.ok)throw Error();
 const opts=await res.json();
 const c=register?await navigator.credentials.create({publicKey:PublicKeyCredential.parseCreationOptionsFromJSON(opts)}):await navigator.credentials.get({publicKey:PublicKeyCredential.parseRequestOptionsFromJSON(opts)});
 const v=await fetch(root+"verify-"+(register?"registration":"authentication"),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({response:c.toJSON()})});
 if(!v.ok)throw Error();
 if(register){out.textContent="Passkey saved. Sign in with it to verify.";this.dataset.add="no";this.textContent="Verify passkey";return}
 location.replace(location.pathname==="/sign-in"&&location.search?"/api/auth/oauth2/authorize"+location.search:"/");
 }catch{out.textContent=register?"Could not save. Sign in again or check device approval.":"Passkey unavailable. Try again or use recovery."}finally{this.disabled=false}
};</script>`;
export const addButton = `<button type="button" id="key" data-add="yes">Add passkey</button><output id="result" role="status"></output>`;

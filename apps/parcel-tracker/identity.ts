import { keys, buttons, actions } from "./keys.ts";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import type { Env } from "./store.ts";

export const identity = (e: Env) =>
  betterAuth({
    baseURL: e.ORIGIN,
    secret: e.AUTH_SECRET,
    database: e.DB,
    logger: { disabled: true },
    disabledPaths: ["/token"],
    emailAndPassword: { enabled: true, disableSignUp: true },
    plugins: [
      keys(e),
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        resource: `${e.ORIGIN}/mcp`,
        loginPage: "/sign-in",
        consentPage: "/consent",
        scopes: ["parcel:read", "parcel:write", "parcel:admin"],
        accessTokenExpiresIn: 900,
        allowDynamicClientRegistration: false,
        clientPrivileges: () => false,
      }),
    ],
  });
export const page = (path: string) => {
  const login = path === "/sign-in";
  return new Response(
    `<!doctype html><meta name="viewport" content="width=device-width"><style>body{max-width:26rem;margin:12vh auto;padding:20px;font:17px/1.6 system-ui}input,button{padding:12px;margin:8px;display:block}</style><h1>Parcel tracker</h1>${login ? buttons + actions : ""}<form>${login ? "<input required type=email placeholder=Email><input required type=password placeholder=Password><button>Sign in</button>" : "<p></p><button>Allow</button><button value=no>Deny</button>"}</form><output></output><script>
 const f=document.querySelector("form"),q=new URLSearchParams(location.search)
 if(!${login})document.querySelector("p").textContent="Client "+q.get("client_id")+" requests "+q.get("scope")
 f.onsubmit=async ev=>{ev.preventDefault();const login=${login};try{const r=await fetch("/api/auth/"+(login?"sign-in/email":"oauth2/consent"),{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(login?{email:f[0].value,password:f[1].value}:{accept:ev.submitter.value!=="no",oauth_query:q.toString()})})
 if(!r.ok)throw Error();const data=await r.json();
 location.href=login?(location.search?"/api/auth/oauth2/authorize?"+q.toString():"/"):data.url
 }catch{f.nextElementSibling.textContent="Request failed. Please try again."}}
 </script>`,
    {
      headers: {
        "Content-Type": "text/html",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'",
      },
    },
  );
};

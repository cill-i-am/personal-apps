import { createMachine } from "xstate";

export const mcpAccess = createMachine({
  id: "design-read",
  initial: "pending",
  states: {
    pending: { on: { ACCEPT: { target: "shared" } } },
    shared: { on: { AUTHORIZE: { target: "connected" } } },
    connected: {
      on: {
        REVOKE: { target: "revoked" },
        SIGN_OUT: { target: "signedOut" },
        EXPIRE: { target: "expired" },
        UNVERIFY: { target: "unverified" },
      },
    },
    revoked: { type: "final" },
    signedOut: { type: "final" },
    expired: { type: "final" },
    unverified: { type: "final" },
  },
});

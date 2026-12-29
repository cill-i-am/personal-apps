import { gen, property } from "@anomaly/tear/pbt";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { database } from "./fixture-db.ts";
import { keys, pairing } from "./keys.ts";
import { inSequence } from "./test-sequence.ts";

await test("a device approval is checked before registration and consumed only once", async (t) => {
  await property(
    gen.array(gen.constantFrom("inspect", "other", "verify", "expire", "remove"), {
      minLength: 1,
      maxLength: 5,
    }),
    async (steps) => {
      const fixture = database(t);
      const { db } = fixture;
      db.exec(readFileSync("migrations/0002_auth.sql", "utf-8"));
      db.exec(readFileSync("migrations/0003_passkey.sql", "utf-8"));
      db.exec("INSERT INTO members VALUES ('preview-owner','home','reader')");
      const env = { ...fixture, ORIGIN: "https://fixture.invalid", AUTH_SECRET: "sample" };
      const seed = `${Math.floor(Date.now() / 1000)}.${"1".repeat(64)}`;
      const id = await pairing(seed, env);
      const digest = createHash("sha256").update(id).digest("hex");
      db.prepare("INSERT INTO consent VALUES (?, 'home', unixepoch()+500)").run(`key:${digest}`);
      const hooks = keys(env).options.registration;
      const ctx = { headers: new Headers({ cookie: `__Host-pair=${seed}` }), context: {} };
      let eligible = true;
      await inSequence([...steps, "verify", "verify"], async (step) => {
        if (step === "expire" || step === "remove") {
          db.exec(
            step === "expire" ? "UPDATE consent SET expires=unixepoch()-1" : "DELETE FROM members",
          );
          eligible = false;
          return;
        }
        const check = step === "inspect";
        const other = step === "other";
        const action = check
          ? hooks.resolveUser({ ctx })
          : hooks.afterVerification({ ctx, user: { id: other ? "different" : "preview-owner" } });
        await (eligible && !other ? action : assert.rejects(action, /device approval/u));
        if (!check) {
          eligible = false;
        }
      });
    },
  ).check({ name: "parcel-device", seed: 321_411, maxRuns: 24, failureDir: "none" });
});

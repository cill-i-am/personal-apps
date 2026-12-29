import assert from "node:assert/strict";
import test from "node:test";
import { gen, property } from "@anomaly/tear/pbt";
import { database } from "./fixture-db.ts";
import { message, order, rules, single } from "./mail.fixture.ts";
import { Store, present } from "./store.ts";
import { inSequence } from "./test-sequence.ts";

await test("flagged evidence never becomes a parcel on replay, including after dismissal", async (t) => {
  await property(
    gen.array(gen.constantFrom("dismiss", "advance", "retry"), { minLength: 1, maxLength: 7 }),
    async (steps) => {
      const fixture = database(t);
      const store = new Store(fixture, "sample");
      let now = 1_800_000_000;
      const scan = async (title = "Delivery confirmation") =>
        await store.reconcile(
          single(message("shared", 0, title, order, (now - 1) * 1000)),
          rules,
          now,
        );
      const initial = await scan("Delivery confirmation cancelled");
      assert.equal(initial.flagged, 1);
      const { book } = await store.load();
      const [key] = Object.keys(book.state.review);
      assert.ok(typeof key === "string");
      let dismissed = false;
      await inSequence(steps, async (step) => {
        if (step === "dismiss") {
          const previous = await store.load();
          assert.equal(await store.dismiss(key), true);
          const current = await store.load();
          assert.equal(current.version, previous.version + Number(!dismissed));
          dismissed = true;
        } else {
          now += step === "advance" ? 10_800 : 1;
          const result = await scan();
          assert.equal(result.processed, 0);
        }
        const current = await store.load();
        assert.deepEqual(current.book.state.review, book.state.review);
        assert.equal(present(current.book).review.length, Number(!dismissed));
        assert.deepEqual(current.book.rows, []);
        assert.deepEqual(current.book.outbox, []);
        assert.equal(await new Store(fixture, "elsewhere").dismiss(key), false);
      });
    },
  ).check({ name: "parcel-review", seed: 271_832, maxRuns: 30, failureDir: "none" });
});

import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { message, mock, now, order } from "./mail.fixture.ts";
import { inSequence } from "./test-sequence.ts";

const tracking = "Tracking: TEST12345";
const action = gen.constantFrom("cancel", "deliver", "copy", "late", "retry");
propTest(
  "only confirmed deliveries advance once",
  { seed: 271_828, maxRuns: 50, failureDir: "none" },
  property(gen.array(action, { minLength: 1, maxLength: 6 }), async (sequence, cx) => {
    const { rows, put, run, fail, call } = mock();
    put(message("seed", 0, "Your order has been dispatched", `${order}\n${tracking}`, now));
    await run();
    let confirmed = false;
    let ordered = false;
    const history = async () => {
      const parcels = await rows();
      assert.equal(parcels.length, 1);
      const [parcel] = parcels;
      assert.ok(parcel);
      return { status: parcel.status, events: parcel.events.map((e) => e.status) };
    };
    await inSequence(sequence, async (op) => {
      cx.collect(op);
      if (op === "late" || op === "retry") {
        put(message("older", 0, "Order confirmed", order, now - 1000));
        ordered = true;
      } else {
        const cancelled = op === "cancel";
        put(
          message(
            op,
            4,
            cancelled ? "Delivery confirmation cancelled" : "Delivery confirmation",
            tracking,
            now + (op === "copy" ? 2000 : 1000),
          ),
        );
        confirmed ||= !cancelled;
      }
      if (op === "retry") {
        const before = await history();
        const previous = await run("parcel_mail_status");
        fail(true);
        const failed = await call("sync_parcel_mail", {}, true);
        assert.equal(failed.ok, false);
        const saved = await run("parcel_mail_status");
        assert.equal(saved.through, previous.through);
        assert.ok(saved.retryEnd ?? 0);
        assert.deepEqual(await history(), before);
        fail(false);
        const retried = await run();
        assert.equal(retried.through, saved.retryEnd);
      } else {
        await run();
      }
      const after = await history();
      assert.equal(after.status, confirmed ? "delivered" : "shipped");
      assert.deepEqual(after.events.toSorted(), [
        ...(confirmed ? ["delivered"] : []),
        ...(ordered ? ["ordered"] : []),
        "shipped",
      ]);
      const replay = await run();
      assert.equal(replay.processed, 0);
      assert.deepEqual(await history(), after);
    });
  }),
);

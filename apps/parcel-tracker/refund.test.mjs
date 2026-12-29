import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { add, close, record, update, view } from "./app/domain.ts";

const event = { status: "ordered", at: "2026-03-01T10:00:00Z", detail: "Sample" };
const action = gen.constantFrom(
  "replace",
  "reverse",
  "stale",
  "repeat",
  "close",
  "second",
  "currency",
);
propTest(
  "refund corrections preserve active settlement and explicit closure",
  { seed: 314_159, maxRuns: 60, failureDir: "none" },
  property(
    gen.tuple(gen.constantFrom(true, false), gen.array(action, { minLength: 1, maxLength: 8 })),
    ([expected, steps], cx) => {
      const original = add([], { merchant: "Sample", event });
      const rows = [original];
      const p = add(rows, {
        merchant: "Sample",
        direction: "outbound_return",
        originalId: original.id,
        currency: "EUR",
        ...(expected ? { expectedRefund: 12 } : {}),
        event: { ...event, status: "return_pending" },
      });
      let amount = 12;
      let last = { ...event, status: "refund_landed", amount };
      assert.equal(record(p, last), true);
      let closed = false;
      let size = 2;
      const verify = () => {
        const waiting = expected ? "expected" : "unspecified";
        const snapshot = view(p);
        assert.equal(snapshot.events.length, size);
        assert.equal(snapshot.closedAt !== null, closed);
        assert.equal(snapshot.status, amount === null ? "returned" : "refund_landed");
        assert.equal(snapshot.refund.status, amount === null ? waiting : "landed");
        assert.equal(snapshot.refund.amount, amount);
        assert.equal(snapshot.refund.landedAt, amount === null ? null : "2026-03-01T10:00:00.000Z");
      };
      for (const op of steps) {
        cx.collect(op);
        const before = structuredClone(p);
        const current = p.events.at(-1);
        assert.ok(current);
        const next = { ...event, status: "refund_landed", amount: size + 12 };
        if (op === "close") {
          close(p, "Reviewed");
          closed = true;
        } else if (op === "replace" || op === "reverse") {
          const reverse = op === "reverse";
          last = { ...(reverse ? { ...event, status: "returned" } : next), corrects: current.id };
          assert.equal(record(p, last), true);
          amount = reverse ? null : next.amount;
          size += 1;
        } else if (op === "second" && amount === null && !closed) {
          assert.equal(record(p, next), true);
          last = next;
          ({ amount } = next);
          size += 1;
        } else if (op === "currency" && amount === null) {
          update(rows, p, { currency: "USD" });
          assert.equal(p.currency, "USD");
          update(rows, p, { currency: "EUR" });
        } else {
          if (op === "repeat") {
            assert.equal(record(p, last), false);
          } else if (op === "currency") {
            assert.throws(() => update(rows, p, { currency: "USD" }), /Refund already recorded/u);
          } else if (op === "second") {
            assert.throws(() => record(p, next), closed ? /Closed parcel/u : /Check refund/u);
          } else {
            assert.throws(
              () => record(p, { ...next, corrects: current.corrects ?? "unknown" }),
              /active event/u,
            );
          }
          assert.deepEqual(p, before);
        }
        verify();
      }
    },
  ),
);

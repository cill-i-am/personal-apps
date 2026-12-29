import test from "node:test";
import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/node";
import { registry } from "./app/adapters.ts";
import { add, close, record, refresh, view } from "./app/domain.ts";
import { inSequence } from "./test-sequence.ts";

const event = { status: "ordered", at: "2026-03-01T12:00:00Z", detail: "Sample" };
const order = { merchant: "Sample", orderId: "SAMPLE", event };
const options = { seed: 618_034, maxRuns: 50, failureDir: "none" };
propTest(
  "confirmed delivery can reopen but manual closure survives corrections",
  options,
  property(
    gen.tuple(
      gen.constantFrom("inbound", "outbound_return"),
      gen.array(gen.constantFrom("close", "retract", "repeatStatus", "scan"), {
        minLength: 1,
        maxLength: 8,
      }),
    ),
    async ([direction, steps], cx) => {
      const carrier = "sample-closure";
      let scan = 0;
      registry.set(carrier, {
        detect: () => false,
        fetchStatus: async () => {
          scan += 1;
          return await Promise.resolve({ ...event, status: "delivered", detail: String(scan) });
        },
        normalize: (raw) => raw,
      });
      try {
        const original = add([], { ...order, trackingId: "TRIAL", carrier });
        const p =
          direction === "inbound"
            ? original
            : add([original], {
                ...order,
                direction,
                originalId: original.id,
                trackingId: "RETURN",
                carrier,
              });
        let reason = null;
        let deliveries = 0;
        await inSequence(["scan", ...steps], async (op) => {
          cx.collect(op);
          const previous = structuredClone(p);
          if (op === "scan") {
            const result = await refresh(p);
            assert.equal(result.ok, reason === null);
            if (reason === null) {
              if (direction === "inbound") {
                reason = "Confirmed delivery";
              }
              deliveries += 1;
            } else {
              assert.deepEqual(p, previous);
            }
          } else if (op === "close") {
            close(p, "Reviewed");
            reason ??= "Reviewed";
          } else {
            const target = p.events.at(-1);
            assert.ok(target);
            const delivered = op === "repeatStatus" && target.status === "delivered";
            if (!delivered && target.status === "delivered") {
              deliveries -= 1;
            }
            record(p, {
              ...event,
              status: delivered ? "delivered" : "shipped",
              corrects: target.id,
            });
            if (!delivered && reason === "Confirmed delivery") {
              reason = null;
            }
          }
          assert.equal(p.reason, reason);
          assert.equal(p.auto, reason === "Confirmed delivery");
          assert.equal(p.closedAt === null, reason === null);
          assert.equal(view(p).status, deliveries > 0 ? "delivered" : "shipped");
        });
      } finally {
        registry.delete(carrier);
      }
    },
  ),
);
propTest(
  "identity enrichment, split shipments and conflicting evidence commit atomically",
  options,
  property(
    gen.tuple(
      gen.constantFrom("order", "tracking"),
      gen.array(gen.constantFrom("bad", "merge", "different", "conflict", "replay"), {
        minLength: 1,
        maxLength: 6,
      }),
    ),
    ([first, steps], cx) => {
      const both = { ...order, dataset: "personal", trackingId: "SYNTHETIC", carrier: "dpd_ie" };
      const initial =
        first === "order"
          ? { ...order, dataset: "personal", carrier: "dpd_ie" }
          : {
              merchant: order.merchant,
              event,
              dataset: "personal",
              trackingId: both.trackingId,
              carrier: both.carrier,
            };
      const p = add([], initial);
      const all = [p];
      let complete = false;
      let split = false;
      for (const op of steps) {
        cx.collect(op);
        const before = structuredClone(all);
        if (op === "bad") {
          assert.throws(
            () => add(all, { ...both, event: { ...event, status: "unknown" } }),
            /Invalid event/u,
          );
          assert.deepEqual(all, before);
        } else if (op === "conflict") {
          if (first === "order" && !complete) {
            assert.throws(() => add(all, { ...both, carrier: "generic" }), /carrier conflict/u);
          } else {
            assert.throws(() => add(all, { ...both, merchant: "Other" }), /Ambiguous identity/u);
          }
          assert.deepEqual(all, before);
        } else if (op === "different" && complete) {
          const other = add(all, { ...both, trackingId: "SECOND" });
          assert.notEqual(other.id, p.id);
          split = true;
        } else if (op === "replay" && split && first === "order") {
          assert.throws(() => add(all, initial), /Ambiguous identity/u);
          assert.deepEqual(all, before);
        } else {
          assert.equal(add(all, both), p);
          complete = true;
        }
        assert.equal(all.length, split ? 2 : 1);
        assert.equal(p.events.length, 1);
        assert.equal(p.orderId, complete || first === "order" ? order.orderId : null);
        assert.equal(p.trackingId, complete || first === "tracking" ? both.trackingId : null);
        assert.equal(p.carrier, "dpd_ie");
      }
    },
  ),
);

await test("recording a non-delivery clears an inconsistent automatic closure marker", () => {
  for (const closedAt of [null, ""]) {
    const p = add([], order);
    Object.assign(p, { closedAt, auto: true, reason: "Confirmed delivery" });
    assert.equal(record(p, { ...event, status: "shipped" }), true);
    assert.equal(p.closedAt, null);
    assert.equal(p.auto, false);
    assert.equal(p.reason, null);
  }
});

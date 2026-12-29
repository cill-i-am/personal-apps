import { inSequence } from "./test-sequence.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { gen, property } from "@anomaly/tear/pbt";
import { chromium } from "playwright";
import headless from "@sparticuz/chromium";
import { openBoard } from "./browser-host.ts";

const parcel = (id = "Shop", closed = false, direction = "inbound") => ({
  id,
  merchant: id,
  closed,
  direction,
  carrier: "generic",
  status: "shipped",
  expected: null,
  delivered: null,
  deadline: null,
  refund: null,
  amount: null,
  currency: null,
  events: [{ status: "in_transit", at: "2026-01-01" }],
});
const browser = await chromium.launch(
  process.platform === "darwin"
    ? { channel: "chrome" }
    : { args: headless.args, executablePath: await headless.executablePath() },
);
try {
  const open = openBoard.bind(undefined, browser);
  const board = {
    canReview: true,
    retry: false,
    through: null,
    candidates: [],
    parcels: [parcel("Shop"), parcel("Closed", true), parcel("ReturnCo", true, "outbound_return")],
    review: [{ key: "a", reason: "check_order", when: 1_704_067_200 }],
  };

  await Promise.all(
    Array.from(["/", "/mail"], async (path) => {
      await test(`invalid direct board on ${path}`, async (t) => {
        const ui = await open(t, path);
        assert.equal(ui.url, path === "/" ? "/data" : "/data/mail");
        assert.match(await ui.text(), /Reload to retry/u);
      });
    }),
  );
  await test("embedded fallback, tabs and empty rows", async (t) => {
    const ui = await open(t);
    await ui.publish({});
    assert.match(await ui.text(), /list_parcels in chat/u);
    await ui.publish(board);

    assert.match(await ui.text(), /Shop/u);
    assert.doesNotMatch(await ui.text(), /Closed|ReturnCo/u);
    await ui.click("Returns");
    assert.match(await ui.text(), /ReturnCo/u);
    assert.doesNotMatch(await ui.text(), /Shop|Closed/u);
    await ui.click("All");
    assert.match(await ui.text(), /Shop.*Closed.*ReturnCo/su);
    await ui.click("Review");
    assert.match(await ui.text(), /check order.*Received 1 Jan/su);
    assert.doesNotMatch(await ui.text(), /Shop|Closed|ReturnCo/u);
    await ui.publish({ ...board, parcels: [], review: [] });

    assert.match(await ui.text(), /Nothing pending/u);
    await inSequence(["All", "Open", "Returns"], async (tab) => {
      await ui.click(tab);
      assert.match(await ui.text(), /No parcels in this view/u);
    });
  });
  await Promise.all(
    Array.from([-9e12, 9e12], async (when) => {
      await test(`Review timestamp ${when}`, async (t) => {
        const ui = await open(t);
        await ui.publish({
          ...board,
          review: [...board.review, { key: "b", reason: "bad_date", when }],
        });

        await ui.click("Review");
        assert.match(await ui.text(), /Received 1 Jan.*Received Invalid Date/su);
      });
    }),
  );
  await test("host updates preserve selection and revoke review access", async (t) => {
    const ui = await open(t);
    await ui.publish(board);

    await ui.click("All");
    await ui.click("Shop");
    await ui.publish({
      ...board,
      parcels: [parcel("Shop"), parcel("NewCo", true)],
      canReview: false,
    });
    await ui.publish({});

    assert.doesNotMatch(await ui.text(), /unavailable|Reload to retry/iu);
    assert.match(await ui.text(), /in transit.*NewCo/su);
    assert.doesNotMatch(await ui.text(), /Closed/u);
    await ui.click("Review");
    assert.doesNotMatch(await ui.text(), /Acknowledge/u);
    assert.equal(await ui.mounts(), 1);
  });
  await test("a refresh reply cannot override a newer host publication", async (t) => {
    const ui = await open(t);
    await property(
      gen.array(gen.constantFrom("empty", "valid", "invalid"), { minLength: 1, maxLength: 4 }),
      async (updates) => {
        await ui.publish(board);
        await ui.click("Refresh");
        await inSequence(updates, async (update) => {
          await ui.publish(
            update === "invalid"
              ? {}
              : { ...board, parcels: update === "empty" ? [] : [parcel("Latest")] },
          );
        });
        await ui.respond({ content: [], isError: true });
        const text = await ui.text();
        const last = updates.findLast((entry) => entry !== "invalid");
        assert.equal(text.includes("Could not complete"), last === undefined);
        assert.equal(text.includes("Latest"), last === "valid");
        assert.equal(text.includes("Shop"), last === undefined);
        assert.equal(text.includes("No parcels in this view"), last === "empty");
      },
    ).check({ name: "parcel-host", seed: 271_831, maxRuns: 10, failureDir: "none" });
  });
  await test("new host data survives an older refresh", async (t) => {
    const ui = await open(t);
    await ui.publish(board);

    await ui.click("Refresh");
    assert.match(await ui.text(), /Checking/u);
    await ui.publish({ ...board, parcels: [parcel("Latest")] });
    await ui.respond({ content: [], structuredContent: board });

    assert.match(await ui.text(), /Refresh.*Latest/su);
    assert.doesNotMatch(await ui.text(), /Shop/u);
  });
  await test("back-to-back results and a subsequent explicit refresh", async (t) => {
    const ui = await open(t);
    await ui.publish(board, { ...board, parcels: [parcel("Second")] });

    assert.match(await ui.text(), /Second/u);
    assert.equal(await ui.mounts(), 1);
    await ui.click("Refresh");
    await ui.respond({ content: [], structuredContent: board });

    assert.match(await ui.text(), /Refresh.*Shop/su);
    assert.doesNotMatch(await ui.text(), /Second/u);
  });

  await test("refresh failure keeps the last board until a valid host update", async (t) => {
    const ui = await open(t);
    await ui.publish(board);

    await ui.click("Refresh");
    await ui.respond({ content: [], isError: true });

    assert.match(await ui.text(), /Could not complete.*Shop/su);
    await ui.publish({});

    assert.match(await ui.text(), /Could not complete.*Shop/su);
    await ui.publish({ ...board, parcels: [] });

    assert.match(await ui.text(), /No parcels in this view/u);
    assert.doesNotMatch(await ui.text(), /Could not complete/u);
  });
  await Promise.all(
    Array.from([false, true], async (failed) => {
      await test(`host push during acknowledgement, failure=${failed}`, async (t) => {
        const ui = await open(t);
        await ui.publish(board);

        await ui.click("Review");
        await ui.click("Acknowledge");
        await ui.publish({ ...board, canReview: false, parcels: [parcel("Latest")] });
        await ui.respond(
          failed
            ? { content: [], isError: true }
            : {
                content: [],
                structuredContent: { ...board, review: [] },
              },
        );

        assert.match(
          await ui.text(),
          failed ? /Could not complete.*check order/su : /Nothing pending/u,
        );
        assert.doesNotMatch(await ui.text(), /Acknowledge/u);
        await ui.click("All");
        assert.match(await ui.text(), /Latest/u);
      });
    }),
  );
} finally {
  await browser.close();
}

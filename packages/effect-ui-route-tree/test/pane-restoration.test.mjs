import assert from "node:assert/strict";
import test from "node:test";
import { run } from "./pane-driver.mts";
import { chromium } from "playwright";

const browser = await chromium.launch({ channel: "chrome" });

try {
  await test("an absent row falls back to the saved pixel position", async () => {
    const r = await run(browser, "fallback");
    assert.deepEqual(r.get("seed"), []);
    assert.deepEqual(r.get("scrolls"), [[3, 35]]);
    assert.deepEqual(r.get("final"), []);
  });
  const fault = async (failure) => {
    assert.ok(typeof failure === "string");
    await test(`failed ${failure} leaves no pane callback that can overwrite a subsequent restore`, async () => {
      const r = await run(browser, failure);
      assert.deepEqual(r.get("seed"), []);
      assert.equal(r.get("same"), true);
      assert.deepEqual(r.get("targets"), failure === "observe" ? ["content", "element"] : []);
      assert.equal(r.get("callback"), failure === "observe");
      assert.deepEqual(r.get("immediately"), []);
      assert.deepEqual(r.get("afterClose"), []);
      assert.deepEqual(r.get("captures"), [35]);
      assert.deepEqual(r.get("scrolls"), [[3, 65]]);
      assert.deepEqual(r.get("retries"), [[3, 65]]);
      assert.equal(r.get("disconnects"), failure === "observe" ? 1 : 0);
      assert.deepEqual(r.get("final"), []);
    });
  };
  await fault("locate");
  await fault("observe");
  const intents = ["pointerdown", "touchstart", "wheel", "keydown"];
  const restore = async (next) => {
    assert.ok(typeof next === "string");
    await test(`pending pane restoration on ${next}`, async () => {
      const r = await run(browser, next);
      assert.deepEqual(r.get("seed"), []);
      assert.deepEqual(r.get("targets"), ["content", "element"]);
      assert.equal(r.get("callback"), true);
      assert.deepEqual(r.get("bound"), ["scroll", ...intents]);
      assert.equal(r.get("delivered"), true);
      assert.deepEqual(r.get("pending"), []);
      const expected = next === "grow" ? [[3, 125]] : [];
      if (next !== "close") {
        assert.deepEqual(r.get("beforeReplay"), expected);
      }
      assert.deepEqual(r.get("scrolls"), expected);
      assert.deepEqual(r.get("position"), next === "grow" ? [3, 125] : [0, 0]);
      assert.equal(r.get("disconnects"), 1);
      assert.deepEqual(r.get("final"), []);
    });
  };
  await restore("grow");
  await restore("close");
  await restore("pointerdown");
  await restore("touchstart");
  await restore("wheel");
  await restore("keydown");
} finally {
  await browser.close();
}

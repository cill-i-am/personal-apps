import { expect, test } from "vitest";
import { waitForReadback } from "./index.ts";

test("elapsed time bounds even a late ready response", async () => {
  let now = 0;
  const clock = {
    now: () => now,
    sleep: async () => {
      await Promise.resolve();
      throw new Error("unexpected sleep");
    },
  };
  await expect(
    waitForReadback(async (signal) => {
      expect(signal.aborted).toBe(false);
      now = 30_000;
      return await Promise.resolve("ready" as const);
    }, clock),
  ).rejects.toThrow("timed out");
});
test("never reissue a read after deadline or retry a fatal decision", async () => {
  let reads = 0;
  let now = 0;
  const clock = {
    now: () => now,
    sleep: async () => {
      now = 31_000;
      await Promise.resolve();
    },
  };
  await expect(
    waitForReadback(async () => {
      reads += 1;
      return await Promise.resolve("stale" as const);
    }, clock),
  ).rejects.toThrow("timed out");
  expect(reads).toBe(1);
  const fatal = new Error("foreign version");
  await expect(waitForReadback(async () => await Promise.resolve({ fatal }), clock)).rejects.toBe(
    fatal,
  );
});

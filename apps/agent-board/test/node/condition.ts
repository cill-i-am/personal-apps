import { setTimeout as schedulePoll } from "node:timers/promises";

export const waitForCondition = async (
  probe: () => boolean | Promise<boolean>,
  timeout: number,
  interval = 20,
) => {
  const deadline = Date.now() + timeout;
  const observe: () => Promise<void> = async () => {
    if (await probe()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error("Observable condition not reached before deadline");
    }
    await schedulePoll(interval);
    await observe();
  };
  await observe();
};

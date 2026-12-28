import { setTimeout as delay } from "node:timers/promises";

export type Decision = "ready" | "stale" | { fatal: Error };
export interface Clock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

const system: Clock = { now: () => performance.now(), sleep: delay };
export const waitForReadback = async (
  read: (signal: AbortSignal) => Promise<Decision>,
  clock: Clock = system,
) => {
  const deadline = clock.now() + 30_000;
  const timeout = new Error("Release readback timed out");
  const attempt: (backoff: number) => Promise<void> = async (backoff) => {
    const remaining = deadline - clock.now();
    if (remaining <= 0) {
      throw timeout;
    }
    const decision = await read(AbortSignal.timeout(Math.ceil(remaining)));
    if (clock.now() >= deadline) {
      throw timeout;
    }
    if (decision === "ready") {
      return;
    }
    if (decision !== "stale") {
      throw decision.fatal;
    }
    if (backoff > 8000 || clock.now() + backoff >= deadline) {
      throw timeout;
    }
    await clock.sleep(backoff);
    await attempt(backoff * 2);
  };
  await attempt(500);
};

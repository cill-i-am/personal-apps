import type { CallbackResult, Capture, ExpiryReason } from "@personal-apps/outcomes/http";

export const reportCallback = async (
  sink: Capture,
  rowsWritten: number,
  id: string,
  attempt: number,
  outcome: "Pending" | "Delivered" | "Failed",
  start: number,
  dependency: CallbackResult,
) => {
  try {
    if (!(rowsWritten > 0)) {
      return false;
    }
    const durationMs = Math.max(0, Date.now() - start);
    const bytes = new TextEncoder().encode(`board:delivery:v1:${id}`);
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const operation = Array.from(new Uint8Array(hash), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    await sink({
      version: 1,
      app: "board",
      hop: "callback",
      operation,
      attempt,
      outcome,
      durationMs,
      dependency,
    });
    return true;
  } catch {
    return false;
  }
};

export const reportExpiry = async (
  sink: Capture,
  reason: ExpiryReason,
  affected: number,
  started: number,
) => {
  if (affected <= 0) {
    return;
  }
  try {
    await sink({
      version: 1,
      app: "board",
      operation: crypto.randomUUID(),
      hop: "expiry",
      reason,
      outcome: "Expired",
      affected,
      durationMs: Math.max(0, Date.now() - started),
    });
  } catch {
    // WARNING: Expiry is already committed and must not be retried on sink failure.
  }
};

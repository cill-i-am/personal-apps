export type BrowserOutcome =
  | "transport_failed"
  | "body_failed"
  | "http_failed"
  | "tool_failed"
  | "invalid_board"
  | "validated";
type Hop = "push" | "tool" | "direct";
type Sink = (event: {
  app: "parcel";
  hop: Hop;
  operation: string;
  outcome: BrowserOutcome;
  durationMs: number;
  attempt: 1;
  version: 1;
}) => undefined | Promise<void>;
export const browserCapture: Sink | undefined = undefined;
export const beginBrowser = (hop: Hop, sink?: Sink) => {
  if (!sink) {
    return null;
  }
  try {
    const operation = crypto.randomUUID();
    const start = performance.now();
    return (outcome: BrowserOutcome) => {
      try {
        const pending = sink({
          app: "parcel",
          hop,
          operation,
          outcome,
          durationMs: Math.round(performance.now() - start),
          attempt: 1,
          version: 1,
        });
        if (pending) {
          pending.catch(() => false);
        }
        return true;
      } catch {
        return false;
      }
    };
  } catch {
    return null;
  }
};

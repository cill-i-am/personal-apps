export interface ReadOutcome {
  readonly version: 1;
  readonly app: "sigen";
  readonly hop: "client_read";
  readonly operation: string;
  readonly attempt: 1 | 2;
  readonly durationMs: number;
  readonly outcome: "succeeded" | "failed";
}

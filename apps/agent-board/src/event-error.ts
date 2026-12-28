type EventCode = -32_602 | -32_023 | -32_024 | -32_025 | -32_026;
export class EventError extends Error {
  readonly code: EventCode;
  readonly data: Record<string, unknown> | undefined;
  constructor(code: EventCode, message: string, data?: Record<string, unknown>) {
    super(message);
    this.name = "EventError";
    this.code = code;
    this.data = data;
  }
}

export class FaultError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "FaultError";
    this.status = status;
  }
}
export const reject = (status: number, message: string): never => {
  throw new FaultError(status, message);
};

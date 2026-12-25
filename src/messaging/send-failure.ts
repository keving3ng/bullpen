export class SendFailure extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly deliveredChunks: number,
  ) {
    super(message);
    this.name = 'SendFailure';
  }
}

export function isSendFailure(value: unknown): value is SendFailure {
  return value instanceof SendFailure;
}

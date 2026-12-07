/**
 * BULLPEN-55: a Telegram send that failed. `retryable` is true for failures that may pass later (network error,
 * timeout, HTTP 429 or 5xx); `deliveredChunks` counts the leading bubbles Telegram already accepted, so a resend
 * starts after them and Kevin never gets a bubble twice. The message never contains the request URL (it holds the bot token).
 */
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

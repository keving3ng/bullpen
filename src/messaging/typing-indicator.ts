/**
 * Telegram "typing…" status while Leon works on one of Kevin's messages (BULLPEN-39).
 *
 * Telegram shows a chat action for about 5 s, so it is re-sent every ~4 s until the work settles
 * (reply sent, error or crash), and never longer than a hard cap, so a hung turn cannot leak the timer.
 * The indicator is best effort: a failed or slow sendChatAction is logged and never delays, blocks or
 * fails the work it decorates.
 */

/** Sends one sendChatAction "typing". Throws on failure; the signal aborts the request when the indicator stops. */
export type SendTyping = (signal: AbortSignal) => Promise<void>;

/** Runs `work` with the typing indicator shown, and returns (or throws) exactly what `work` does. */
export type TypingIndicator = <T>(work: () => Promise<T>) => Promise<T>;

export const TYPING_REFRESH_MS = 4_000;
/** Leon's Kevin-turn timeout is 10 min; the extra 2 min covers delivering the reply. */
export const TYPING_MAX_MS = 12 * 60_000;

export interface TypingIndicatorOptions {
  sendTyping: SendTyping;
  /**
   * Called with a short message for a failed sendChatAction (never with the request URL: it embeds the bot token).
   * Each distinct message is reported once per turn, so an outage logs one line, not one every refresh.
   */
  onError: (message: string) => void;
  refreshMs?: number;
  maxMs?: number;
}

function failureMessage(cause: unknown): string {
  if (cause instanceof Error && cause.name === 'TelegramApiError') return cause.message;
  return `sendChatAction failed: ${cause instanceof Error ? cause.name : 'UnknownError'}`;
}

export function createTypingIndicator(opts: TypingIndicatorOptions): TypingIndicator {
  const refreshMs = opts.refreshMs ?? TYPING_REFRESH_MS;
  const maxMs = opts.maxMs ?? TYPING_MAX_MS;

  return async <T>(work: () => Promise<T>): Promise<T> => {
    const abort = new AbortController();
    let inFlight = false;
    let stopped = false;
    const reported = new Set<string>();

    const report = (message: string): void => {
      if (reported.has(message)) return;
      reported.add(message);
      try {
        opts.onError(message);
      } catch {
        // Logging the indicator's failure must not break the turn either.
      }
    };

    const tick = (): void => {
      // Skip a refresh while the previous request is still pending: one at a time, never a pile-up.
      if (stopped || inFlight) return;
      inFlight = true;
      let pending: Promise<void>;
      try {
        pending = opts.sendTyping(abort.signal);
      } catch (cause) {
        inFlight = false;
        report(failureMessage(cause));
        return;
      }
      pending.then(
        () => { inFlight = false; },
        (cause: unknown) => {
          inFlight = false;
          // An abort caused by stop() is the normal end, not a failure.
          if (!stopped) report(failureMessage(cause));
        },
      );
    };

    const interval = setInterval(tick, refreshMs);
    const cap = setTimeout(stop, maxMs);
    // Neither timer may keep the process alive on shutdown.
    interval.unref?.();
    cap.unref?.();

    function stop(): void {
      if (stopped) return;
      stopped = true;
      clearInterval(interval);
      clearTimeout(cap);
      abort.abort();
    }

    tick();
    try {
      return await work();
    } finally {
      stop();
    }
  };
}

/** For tests and callers without Telegram: runs the work as is. */
export const noTypingIndicator: TypingIndicator = (work) => work();

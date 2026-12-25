export type SendTyping = (signal: AbortSignal) => Promise<void>;

export type TypingIndicator = <T>(work: () => Promise<T>) => Promise<T>;

export const TYPING_REFRESH_MS = 4_000;
export const TYPING_MAX_MS = 12 * 60_000;

export interface TypingIndicatorOptions {
  sendTyping: SendTyping;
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
      } catch {}
    };

    const tick = (): void => {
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
          if (!stopped) report(failureMessage(cause));
        },
      );
    };

    const interval = setInterval(tick, refreshMs);
    const cap = setTimeout(stop, maxMs);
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

import { API_SPEND_CHECK_INTERVAL_MS, checkApiSpend, type ApiSpendCheckDeps } from './api-spend-check.js';

const FIRST_CHECK_DELAY_MS = 60_000;

export async function runApiSpendCheck(deps: ApiSpendCheckDeps, sleep: (ms: number, signal: AbortSignal) => Promise<void>, signal: AbortSignal, onError: (error: unknown) => void): Promise<void> {
  let delayMs = FIRST_CHECK_DELAY_MS;
  while (!signal.aborted) {
    await sleep(delayMs, signal);
    if (signal.aborted) return;
    try {
      await checkApiSpend(deps);
    } catch (error) {
      onError(error);
    }
    delayMs = API_SPEND_CHECK_INTERVAL_MS;
  }
}

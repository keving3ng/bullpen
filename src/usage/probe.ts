import type { DatabaseSync } from 'node:sqlite';
import type { Options, Query, SDKUserMessage, query } from '@anthropic-ai/claude-agent-sdk';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { readingsFromUsageResponse } from './readings.js';
import type { WindowReading } from './readings.js';

const PROBE_TIMEOUT_MS = 20_000;
const PROBE_ACTOR = 'usage-probe';
const UNAVAILABLE_STAGE = 'usage_probe_unavailable';
const TIMEOUT_MESSAGE = 'usage probe timed out';
const NULL_LIMITS_MESSAGE = 'usage response has no rate_limits';

/** The slice of the SDK `query` the probe uses; tests inject a fake. */
export type UsageQueryFn = (
  params: Parameters<typeof query>[0],
) => Pick<Query, 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET' | 'interrupt'>;

export interface UsageProbeDeps {
  query: UsageQueryFn;
  env: () => Record<string, string>;
  cwd: string;
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  timeoutMs?: number;
}

/** A streaming prompt that never yields a message; it ends only when `signal` aborts. */
async function* silentPrompt(signal: AbortSignal): AsyncGenerator<SDKUserMessage, void> {
  if (!signal.aborted) {
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildOptions(deps: UsageProbeDeps, abortController: AbortController): Options {
  return {
    abortController,
    tools: [],
    mcpServers: {},
    settingSources: [],
    cwd: deps.cwd,
    env: deps.env(),
  };
}

/** Rejects after `ms`; `cancel` clears the timer so a finished probe leaves nothing pending. */
function timeoutAfter(ms: number): { promise: Promise<never>; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(TIMEOUT_MESSAGE)), ms);
  });
  return { promise, cancel: () => clearTimeout(timer) };
}

/**
 * EXPERIMENTAL. Reads the subscription windows actively through the SDK's usage method on a query that
 * never runs a turn. Returns undefined on timeout (the next call may retry). A null `rate_limits` or any
 * other failure logs `usage_probe_unavailable` once and disables the probe until restart.
 */
export function createUsageProbe(deps: UsageProbeDeps): () => Promise<WindowReading[] | undefined> {
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  let disabled = false;

  function disable(reason: string): void {
    disabled = true;
    appendEvent(deps.db, deps.redactor, { actor: PROBE_ACTOR, kind: 'error', payload: { stage: UNAVAILABLE_STAGE, message: reason } });
  }

  async function interruptQuietly(handle: Pick<Query, 'interrupt'> | undefined): Promise<void> {
    if (handle === undefined) return;
    try {
      await handle.interrupt();
    } catch {
      // The probe is finished either way; a failed interrupt must not mask its result.
    }
  }

  return async function probe(): Promise<WindowReading[] | undefined> {
    if (disabled) return undefined;
    const abortController = new AbortController();
    const timeout = timeoutAfter(timeoutMs);
    let handle: Pick<Query, 'interrupt'> | undefined;
    try {
      const opened = deps.query({ prompt: silentPrompt(abortController.signal), options: buildOptions(deps, abortController) });
      handle = opened;
      const usage = opened.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
      const response: unknown = await Promise.race([usage, timeout.promise]);
      const readings = readingsFromUsageResponse(response, deps.now().toISOString());
      if (readings === undefined) disable(NULL_LIMITS_MESSAGE);
      return readings;
    } catch (error) {
      if (!(error instanceof Error && error.message === TIMEOUT_MESSAGE)) disable(messageOf(error));
      return undefined;
    } finally {
      timeout.cancel();
      await interruptQuietly(handle);
      abortController.abort();
    }
  };
}

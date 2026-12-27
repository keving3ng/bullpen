import { fastModeOffOptions } from '../runtime-settings.js';
import type { DatabaseSync } from 'node:sqlite';
import type { Options, Query, SDKUserMessage, query } from '@anthropic-ai/claude-agent-sdk';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { readingsFromUsageResponse } from './readings.js';
import type { WindowReading } from './readings.js';
import { errorMessage } from '../errors.js';
import { TimeoutError, withTimeout } from '../async.js';
import { probeByTurn } from './turn-probe.js';
import { meteredQuery } from './model-calls.js';
import type { UsageRowSink } from './usage-rows.js';
import type { QueryFn } from '../leon/agent.js';

const PROBE_TIMEOUT_MS = 20_000;
const PROBE_ACTOR = 'usage-probe';
const UNAVAILABLE_STAGE = 'usage_probe_unavailable';
const INTERRUPT_TIMEOUT_MS = 2_000;
const NULL_LIMITS_MESSAGE = 'usage response has no rate_limits';

const NO_PROFILE_SCOPE_HINT = 'Claude Code sees no claude.ai plan profile for this token (not a subscriber, or no user:profile scope, as with an inference-only setup-token)';

function nullLimitsDetail(response: unknown): string {
  if (typeof response !== 'object' || response === null) return NULL_LIMITS_MESSAGE;
  const available = 'rate_limits_available' in response ? String(response.rate_limits_available) : 'absent';
  const subscription = 'subscription_type' in response ? String(response.subscription_type) : 'absent';
  const hint = available === 'false' ? `: ${NO_PROFILE_SCOPE_HINT}` : '';
  return `${NULL_LIMITS_MESSAGE} (rate_limits_available=${available}, subscription_type=${subscription})${hint}`;
}

export type UsageQueryFn = (
  params: Parameters<typeof query>[0],
) => Pick<Query, 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET' | 'interrupt'>;

export interface UsageProbeDeps {
  query: UsageQueryFn;
  env: () => Record<string, string> | Promise<Record<string, string>>;
  cwd: string;
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  timeoutMs?: number;
  turn?: { query: QueryFn; usageRows: UsageRowSink };
}

export type UsageProbe = (() => Promise<WindowReading[] | undefined>) & { available: () => boolean; lastMiss: () => string | undefined };

async function* silentPrompt(signal: AbortSignal): AsyncGenerator<SDKUserMessage, void> {
  if (!signal.aborted) {
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
  }
}

function buildOptions(deps: UsageProbeDeps, env: Record<string, string>, abortController: AbortController): Options {
  return {
    abortController,
    tools: [],
    mcpServers: {},
    settingSources: [],
    ...fastModeOffOptions(),
    cwd: deps.cwd,
    env,
  };
}

export function createUsageProbe(deps: UsageProbeDeps): UsageProbe {
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  let disabled = false;
  let missReported = false;
  let lastMiss: string | undefined;

  function disable(reason: string): void {
    disabled = true;
    lastMiss = deps.redactor.redact(`probe off until restart: ${reason}`);
    appendEvent(deps.db, deps.redactor, { actor: PROBE_ACTOR, kind: 'error', payload: { stage: UNAVAILABLE_STAGE, message: reason } });
  }

  function reportMiss(reason: string): void {
    lastMiss = deps.redactor.redact(reason);
    if (missReported) return;
    missReported = true;
    appendEvent(deps.db, deps.redactor, { actor: PROBE_ACTOR, kind: 'error', payload: { stage: UNAVAILABLE_STAGE, message: reason } });
  }

  async function interruptQuietly(handle: Pick<Query, 'interrupt'> | undefined): Promise<void> {
    if (handle === undefined) return;
    try {
      await withTimeout(handle.interrupt(), INTERRUPT_TIMEOUT_MS, 'interrupt');
    } catch {}
  }

  async function readByTurn(turn: NonNullable<UsageProbeDeps['turn']>, env: Record<string, string>): Promise<WindowReading[] | undefined> {
    const abortController = new AbortController();
    const metered = meteredQuery(turn.query, deps.db, deps.redactor, 'usage_probe', turn.usageRows);
    try {
      const result = await probeByTurn({ query: metered, options: buildOptions(deps, env, abortController), timeoutMs, now: deps.now });
      lastMiss = result.miss === undefined ? undefined : deps.redactor.redact(result.miss);
      return result.readings;
    } finally {
      abortController.abort();
    }
  }

  async function probe(): Promise<WindowReading[] | undefined> {
    if (disabled && deps.turn === undefined) return undefined;
    const env = await withTimeout(Promise.resolve(deps.env()), timeoutMs, 'usage probe token read');
    const readings = disabled ? undefined : await readByUsageCall(env);
    if (readings !== undefined || deps.turn === undefined) return readings;
    return readByTurn(deps.turn, env);
  }

  async function readByUsageCall(env: Record<string, string>): Promise<WindowReading[] | undefined> {
    const abortController = new AbortController();
    let handle: Pick<Query, 'interrupt'> | undefined;
    try {
      const opened = deps.query({ prompt: silentPrompt(abortController.signal), options: buildOptions(deps, env, abortController) });
      handle = opened;
      const usage = opened.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true });
      const response: unknown = await withTimeout(usage, timeoutMs, 'usage probe');
      const readings = readingsFromUsageResponse(response, deps.now().toISOString());
      if (readings === undefined) reportMiss(nullLimitsDetail(response));
      else {
        missReported = false;
        lastMiss = undefined;
      }
      return readings;
    } catch (error) {
      if (error instanceof TimeoutError) lastMiss = 'usage probe timed out';
      else disable(errorMessage(error));
      return undefined;
    } finally {
      abortController.abort();
      await interruptQuietly(handle);
    }
  }

  return Object.assign(probe, { available: () => !disabled || deps.turn !== undefined, lastMiss: () => lastMiss });
}

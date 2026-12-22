import { fastModeOffOptions } from '../runtime-settings.js';
import type { DatabaseSync } from 'node:sqlite';
import type { Options, Query, SDKUserMessage, query } from '@anthropic-ai/claude-agent-sdk';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { readingsFromUsageResponse } from './readings.js';
import type { WindowReading } from './readings.js';
import { errorMessage } from '../errors.js';
import { TimeoutError, withTimeout } from '../async.js';

const PROBE_TIMEOUT_MS = 20_000;
const PROBE_ACTOR = 'usage-probe';
const UNAVAILABLE_STAGE = 'usage_probe_unavailable';
/** How long `interrupt()` may take before the probe stops waiting for it. */
const INTERRUPT_TIMEOUT_MS = 2_000;
const NULL_LIMITS_MESSAGE = 'usage response has no rate_limits';

/**
 * BULLPEN-259: Claude Code asks the plan's usage endpoint only for a claude.ai subscriber whose token carries the
 * profile scope; a long-lived `claude setup-token` token is inference-only, so `rate_limits_available` is false.
 */
const NO_PROFILE_SCOPE_HINT = 'Claude Code sees no claude.ai plan profile for this token (not a subscriber, or no user:profile scope, as with an inference-only setup-token)';

/** Why the SDK says plan limits are missing (`rate_limits_available`, `subscription_type`), so the event names the cause. */
function nullLimitsDetail(response: unknown): string {
  if (typeof response !== 'object' || response === null) return NULL_LIMITS_MESSAGE;
  const available = 'rate_limits_available' in response ? String(response.rate_limits_available) : 'absent';
  const subscription = 'subscription_type' in response ? String(response.subscription_type) : 'absent';
  const hint = available === 'false' ? `: ${NO_PROFILE_SCOPE_HINT}` : '';
  // Claude Code's own rule (SDK 0.3.334 binary): rate_limits_available = claude.ai subscriber && profile scope.
  return `${NULL_LIMITS_MESSAGE} (rate_limits_available=${available}, subscription_type=${subscription})${hint}`;
}

/** The slice of the SDK `query` the probe uses; tests inject a fake. */
export type UsageQueryFn = (
  params: Parameters<typeof query>[0],
) => Pick<Query, 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET' | 'interrupt'>;

export interface UsageProbeDeps {
  query: UsageQueryFn;
  /** May read the OAuth token from the vault, so it may be async; a throw fails this probe only. */
  env: () => Record<string, string> | Promise<Record<string, string>>;
  cwd: string;
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  timeoutMs?: number;
}

/**
 * One probe run; `available()` is false once the probe has disabled itself (until restart). `lastMiss()` (BULLPEN-259)
 * is why the latest probe returned no readings (no secrets: field values and error text, redacted), undefined after a success.
 */
export type UsageProbe = (() => Promise<WindowReading[] | undefined>) & { available: () => boolean; lastMiss: () => string | undefined };

/** A streaming prompt that never yields a message; it ends only when `signal` aborts. */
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

/**
 * EXPERIMENTAL. Reads the subscription windows actively through the SDK's usage method on a query that
 * never runs a turn. Returns undefined on timeout (the next call may retry). BULLPEN-167: a null `rate_limits` is a
 * miss, not a verdict: it logs `usage_probe_unavailable` once until a probe succeeds again, and the next call retries.
 * Any other failure logs once and disables the probe until restart.
 */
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
    // Bounded: after a timeout the SDK process is the likeliest thing to be stuck, so interrupt may never settle.
    try {
      await withTimeout(handle.interrupt(), INTERRUPT_TIMEOUT_MS, 'interrupt');
    } catch {
      // The probe is finished either way; a failed or stuck interrupt must not mask its result.
    }
  }

  async function probe(): Promise<WindowReading[] | undefined> {
    if (disabled) return undefined;
    // Outside the try: a failed or hung token read (vault hiccup) throws to the caller once, without disabling the probe.
    const env = await withTimeout(Promise.resolve(deps.env()), timeoutMs, 'usage probe token read');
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

  return Object.assign(probe, { available: () => !disabled, lastMiss: () => lastMiss });
}

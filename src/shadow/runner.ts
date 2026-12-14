// BULLPEN-129: runs the candidate model (Haiku with the SDK's advisor tool) on a copy of a live turn, off the hot
// path, and stores both outcomes. It never delays or fails the live reply: every error is logged and dropped.
import type { DatabaseSync } from 'node:sqlite';
import type { McpSdkServerConfigWithInstance, Options, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { abortAfter } from '../async.js';
import { errorMessage } from '../errors.js';
import type { QueryFn } from '../leon/agent.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { insertShadowTurn, pruneShadowTurns, shadowTokensToday } from './store.js';
import type { ToolCall } from './store.js';
import { SHADOW_ADVISOR_MODEL, SHADOW_CANDIDATE_MODEL } from './settings.js';
import type { ShadowFunction, ShadowSettings } from './settings.js';
import { stubTools } from './tools.js';
import { isolatedOptions } from '../sdk-query.js';
import { fastModeOffOptions } from '../runtime-settings.js';
import { advisorTally, logAdvisorUse } from './advisor.js';
import type { AdvisorUse } from './advisor.js';

export const SHADOW_TIMEOUT_MS = 5 * 60_000;
export const SHADOW_MAX_TURNS = 20;
const SHADOW_ACTOR = 'shadow';
const SHADOW_MCP_SERVER = 'bullpen';
const TIMEOUT_ERROR = 'shadow run timed out';

/** What the live turn did, handed over after its reply is ready. */
export interface LiveTurn {
  fn: ShadowFunction;
  /** The exact prompt the live model got (prefaces and the message). */
  prompt: string;
  reply: string;
  tools: readonly ToolCall[];
  tokens: number;
  ms: number;
  /** The live turn's list-price cost as the SDK reported it (0 when it reported none). */
  costUsd: number;
}

export interface Shadow {
  /** Starts a shadow run in the background when shadow mode is on for the turn's function. Returns at once; never throws. */
  observe(turn: LiveTurn): void;
}

export interface ShadowDeps {
  query: QueryFn;
  db: DatabaseSync;
  redactor: Redactor;
  settings: ShadowSettings;
  /** The live tools: only their names and schemas are used. */
  tools: SdkMcpToolDefinition[];
  systemPrompt: string;
  env: () => Record<string, string>;
  cwd: string;
  now: () => Date;
  /** Asks the usage guard whether a low-priority autonomous run may start now; shadow runs never override it. */
  admit: () => Promise<boolean>;
  /** Builds the in-process MCP server from the stubbed tools; tests capture the tools here. */
  buildServer?: (tools: SdkMcpToolDefinition[]) => McpSdkServerConfigWithInstance;
}

interface ShadowOutcome {
  reply: string;
  tokens: number;
  advisor: AdvisorUse;
}

function shadowOptions(deps: ShadowDeps, tools: SdkMcpToolDefinition[], abort: AbortController): Options {
  return isolatedOptions({
    abort, systemPrompt: deps.systemPrompt, model: SHADOW_CANDIDATE_MODEL, maxTurns: SHADOW_MAX_TURNS, serverName: SHADOW_MCP_SERVER,
    tools, toolNames: tools.map((tool) => tool.name), buildServer: deps.buildServer,
    // The SDK's native advisor tool: the candidate may consult the stronger model. Fast mode stays pinned off.
    extra: { settings: { ...fastModeOffOptions().settings, advisorModel: SHADOW_ADVISOR_MODEL }, cwd: deps.cwd, env: deps.env() },
  });
}

/** What a result message says: the reply when it succeeded, else why it did not (the advisor use is tallied by the caller). */
function resultOf(message: SDKMessage): { outcome?: Omit<ShadowOutcome, 'advisor'>; failure?: string } | undefined {
  if (message.type !== 'result') return undefined;
  if (message.subtype === 'success' && !message.is_error) {
    return { outcome: { reply: message.result, tokens: message.usage.input_tokens + message.usage.output_tokens } };
  }
  return { failure: message.subtype === 'success' ? message.result : message.errors.join('; ') };
}

/** Runs the candidate to its result; throws the failure text when it did not succeed. */
async function runCandidate(deps: ShadowDeps, prompt: string, tools: SdkMcpToolDefinition[], abort: AbortController): Promise<ShadowOutcome> {
  let outcome: Omit<ShadowOutcome, 'advisor'> | undefined;
  let failure: string | undefined;
  const tally = advisorTally(SHADOW_ADVISOR_MODEL);
  try {
    for await (const message of deps.query({ prompt, options: shadowOptions(deps, tools, abort) })) {
      tally.see(message);
      const result = resultOf(message);
      outcome = result?.outcome ?? outcome;
      failure = result?.failure ?? failure;
    }
  } catch (error) {
    throw new Error(abort.signal.aborted ? TIMEOUT_ERROR : errorMessage(error));
  }
  if (outcome === undefined) throw new Error(failure ?? 'the shadow query ended without a result');
  return { ...outcome, advisor: tally.use() };
}

async function shadowTurn(deps: ShadowDeps, turn: LiveTurn): Promise<void> {
  const calls: ToolCall[] = [];
  const { abort, cancel } = abortAfter(SHADOW_TIMEOUT_MS);
  const started = Date.now();
  const base = {
    fn: turn.fn, ts: deps.now().toISOString(), prompt: deps.redactor.redact(turn.prompt), liveReply: deps.redactor.redact(turn.reply),
    liveTools: [...turn.tools], liveTokens: turn.tokens, liveMs: turn.ms, liveCostUsd: turn.costUsd,
  };
  try {
    const outcome = await runCandidate(deps, turn.prompt, stubTools(deps.tools, turn.tools, calls), abort);
    const { advisor } = outcome;
    insertShadowTurn(deps.db, redactedRecord(deps.redactor, {
      ...base, shadowReply: outcome.reply, shadowTools: calls, shadowTokens: outcome.tokens, shadowMs: Date.now() - started,
      advisorCalls: advisor.calls.length, advisorTokens: advisor.tokens, advisorCostUsd: advisor.costUsd, shadowCostUsd: advisor.turnCostUsd,
    }));
    logAdvisorUse(deps.db, deps.redactor, SHADOW_ACTOR, turn.fn, advisor);
  } finally {
    cancel();
  }
}

function redactedRecord<T extends object>(redactor: Redactor, record: T): T {
  return JSON.parse(redactor.redact(JSON.stringify(record))) as T;
}

/** Records a failed shadow run without its (missing) outcome; a failure of this write is only logged. */
function recordFailure(deps: ShadowDeps, turn: LiveTurn, error: unknown): void {
  const message = deps.redactor.redact(errorMessage(error));
  try {
    insertShadowTurn(deps.db, {
      fn: turn.fn, ts: deps.now().toISOString(), prompt: '', liveReply: '', shadowReply: '', liveTools: [], shadowTools: [],
      liveTokens: turn.tokens, shadowTokens: 0, liveMs: turn.ms, shadowMs: 0, advisorCalls: 0, liveCostUsd: turn.costUsd, error: message,
    });
  } catch (writeError) {
    appendEvent(deps.db, deps.redactor, { actor: SHADOW_ACTOR, kind: 'warn', payload: { stage: 'shadow_record', message: errorMessage(writeError) } });
  }
}

export function createShadow(deps: ShadowDeps): Shadow {
  let running = false;
  return {
    observe(turn) {
      if (!deps.settings.functions.includes(turn.fn) || running) return;
      if (shadowTokensToday(deps.db, deps.now()) >= deps.settings.dailyTokenCap) return;
      running = true;
      void deps.admit()
        .then((allowed) => (allowed ? shadowTurn(deps, turn) : undefined))
        .catch((error: unknown) => recordFailure(deps, turn, error))
        .finally(() => {
          running = false;
          pruneShadowTurns(deps.db, deps.now());
        });
    },
  };
}

import type { DatabaseSync } from 'node:sqlite';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { Options, query, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { clearConversationSession, getConversationSession, saveConversationSession } from '../store/conversations.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { LEON_SYSTEM_PROMPT } from './persona.js';
import { LEON_ACTOR } from './tool-kit.js';
import type { TurnContext, TurnOrigin } from './turn-context.js';

export const LEON_MODEL = 'claude-opus-5-5';
export const LEON_MCP_SERVER = 'bullpen';
export const MAIN_CONVERSATION = 'main';
export const LEON_APOLOGY = 'Sorry, something went wrong on my side handling that. The details are in the event log.';
export const LEON_AUTH_REPLY =
  'My Claude login was rejected. Store a fresh token from `claude setup-token` (it starts with sk-ant-oat) at kv/projects/bullpen/claude-oauth-token, then message me again.';
export const LEON_TIMEOUT_REPLY = 'Sorry, that took too long and I stopped. Try again or ask for less at once.';
/** Wall-clock limit for one Leon turn, including a fresh retry. */
export const LEON_TURN_TIMEOUT_MS = 10 * 60_000;

const OAUTH_SECRET_NAME = 'claude-oauth-token';
const AUTH_ERROR_PATTERN = /401|authenticate|invalid auth token|oauth_token/i;
const MCP_SERVER_VERSION = '1.0.0';
const KEVIN_ACTOR = 'kevin';
const SYSTEM_ACTOR = 'system';
const NO_RESULT_ERROR = 'query ended without a result message';
const TIMEOUT_ERROR = 'turn timed out';
const STALE_TOOL_CALL_ERROR = 'error: this tool call belongs to a turn that has ended; nothing was done';

/**
 * The slice of the SDK's `query` that Leon uses: same parameters, consumed only as an
 * async iterable of SDK messages. The real `query` satisfies it; tests inject a fake.
 */
export type QueryFn = (params: Parameters<typeof query>[0]) => AsyncIterable<SDKMessage>;

export interface LeonDeps {
  query: QueryFn;
  db: DatabaseSync;
  redactor: Redactor;
  tools: SdkMcpToolDefinition[];
  /** Exactly the environment main provides (see prepareLeonEnv). It replaces the subprocess env. */
  env: () => Record<string, string>;
  /** Reads a secret from the vault; used to re-read the OAuth token after an authentication failure. */
  getSecret: (name: typeof OAUTH_SECRET_NAME) => Promise<string>;
  /** Builds Leon's environment around a freshly read OAuth token (see prepareLeonEnv). */
  buildEnv: (oauthToken: string) => Record<string, string>;
  /** Working directory for the Claude Code process: the Bullpen data dir. */
  cwd: string;
  model?: string;
  pathToClaudeCodeExecutable?: string;
  /** Default LEON_TURN_TIMEOUT_MS. */
  turnTimeoutMs?: number;
  /** Shared with Leon's tools: holds the running turn's origin. */
  turn: TurnContext;
}

export interface Leon {
  /**
   * Runs one turn. `origin` says who started it: Kevin's Telegram message (its id and text) or the
   * system (heartbeat/cron). Calls are serialised: a call made during a turn waits for it to end.
   */
  handle(text: string, origin: TurnOrigin): Promise<string>;
}

type TurnOutcome =
  | { ok: true; reply: string; sessionId: string }
  | { ok: false; error: string; timedOut: boolean };

function isAuthFailure(outcome: TurnOutcome): boolean {
  return !outcome.ok && !outcome.timedOut && AUTH_ERROR_PATTERN.test(outcome.error);
}

export function leonAllowedTools(tools: SdkMcpToolDefinition[]): string[] {
  return tools.map((definition) => `mcp__${LEON_MCP_SERVER}__${definition.name}`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type ToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;

/**
 * The tools for one turn: each handler runs only while turn `generation` is still open. A call that
 * arrives after its turn ended (e.g. from a timed-out query) is refused, so it can never act under a
 * later turn's origin.
 */
export function bindToolsToTurn(tools: SdkMcpToolDefinition[], turn: TurnContext, generation: number): SdkMcpToolDefinition[] {
  return tools.map((definition) => ({
    ...definition,
    handler: async (...params: Parameters<SdkMcpToolDefinition['handler']>): Promise<ToolResult> => {
      if (!turn.isCurrent(generation)) return { content: [{ type: 'text', text: STALE_TOOL_CALL_ERROR }], isError: true };
      return definition.handler(...params);
    },
  }));
}

function buildOptions(deps: LeonDeps, env: Record<string, string>, resume: string | undefined, abortController: AbortController, generation: number): Options {
  const tools = bindToolsToTurn(deps.tools, deps.turn, generation);
  const options: Options = {
    abortController,
    systemPrompt: LEON_SYSTEM_PROMPT,
    model: deps.model ?? LEON_MODEL,
    // A fresh server instance per turn (an in-process MCP server binds to one transport), with tools bound to this turn.
    mcpServers: { [LEON_MCP_SERVER]: createSdkMcpServer({ name: LEON_MCP_SERVER, version: MCP_SERVER_VERSION, tools }) },
    allowedTools: leonAllowedTools(deps.tools),
    tools: [],
    permissionMode: 'dontAsk',
    settingSources: [],
    cwd: deps.cwd,
    env,
  };
  if (resume !== undefined) options.resume = resume;
  if (deps.pathToClaudeCodeExecutable !== undefined) options.pathToClaudeCodeExecutable = deps.pathToClaudeCodeExecutable;
  return options;
}

function outcomeFromResult(message: SDKMessage): TurnOutcome | undefined {
  if (message.type !== 'result') return undefined;
  if (message.subtype === 'success' && !message.is_error) {
    return { ok: true, reply: message.result, sessionId: message.session_id };
  }
  const detail = message.subtype === 'success' ? message.result : message.errors.join('; ');
  return { ok: false, error: `${message.subtype}: ${detail}`, timedOut: false };
}

/** Runs one SDK query to completion; never throws. An aborted query reports timedOut. */
async function runQuery(deps: LeonDeps, env: Record<string, string>, prompt: string, resume: string | undefined, abort: AbortController, generation: number): Promise<TurnOutcome> {
  let outcome: TurnOutcome | undefined;
  try {
    for await (const message of deps.query({ prompt, options: buildOptions(deps, env, resume, abort, generation) })) {
      outcome = outcomeFromResult(message) ?? outcome;
    }
  } catch (error) {
    if (abort.signal.aborted) return { ok: false, error: TIMEOUT_ERROR, timedOut: true };
    return { ok: false, error: messageOf(error), timedOut: false };
  }
  if (outcome === undefined && abort.signal.aborted) return { ok: false, error: TIMEOUT_ERROR, timedOut: true };
  return outcome ?? { ok: false, error: NO_RESULT_ERROR, timedOut: false };
}

export function createLeon(deps: LeonDeps): Leon {
  // Replaced after an authentication failure with an env built from a re-read token.
  let currentEnv: () => Record<string, string> = deps.env;

  function log(actor: string, kind: 'message' | 'error', payload: Record<string, unknown>): void {
    appendEvent(deps.db, deps.redactor, { actor, kind, payload });
  }

  /**
   * Resumes the stored session. Any failed resumed turn is retried once as a fresh session;
   * if that also fails the stored session is cleared so the next turn starts fresh. A timed-out
   * turn is not retried (the deadline covers the whole turn).
   */
  async function attemptTurn(text: string, abort: AbortController, generation: number): Promise<TurnOutcome> {
    const resume = getConversationSession(deps.db, MAIN_CONVERSATION);
    const first = await runQuery(deps, currentEnv(), text, resume, abort, generation);
    // An auth failure says nothing about the session, so keep it for the retry with a fresh token.
    if (first.ok || first.timedOut || resume === undefined || isAuthFailure(first)) return first;
    log(LEON_ACTOR, 'error', { stage: 'resume', session: resume, message: first.error });
    const fresh = await runQuery(deps, currentEnv(), text, undefined, abort, generation);
    if (!fresh.ok) clearConversationSession(deps.db, MAIN_CONVERSATION);
    return fresh;
  }

  /** Re-reads the OAuth token and rebuilds Leon's env; false (after logging) if the vault read or rebuild failed. */
  async function reloadEnv(): Promise<boolean> {
    try {
      const rebuilt = deps.buildEnv(await deps.getSecret(OAUTH_SECRET_NAME));
      currentEnv = () => rebuilt;
      return true;
    } catch (error) {
      log(LEON_ACTOR, 'error', { stage: 'claude_auth_reload', message: messageOf(error) });
      return false;
    }
  }

  /** On an authentication failure, re-reads the token and retries the whole turn once. */
  async function attemptTurnWithAuthRetry(text: string, abort: AbortController, generation: number): Promise<TurnOutcome> {
    const first = await attemptTurn(text, abort, generation);
    if (!isAuthFailure(first) || !(await reloadEnv())) return first;
    return attemptTurn(text, abort, generation);
  }

  /** The origin is set for exactly the duration of the turn, so tools read it from deps.turn. */
  async function runTurn(text: string, origin: TurnOrigin): Promise<TurnOutcome> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), deps.turnTimeoutMs ?? LEON_TURN_TIMEOUT_MS);
    const generation = deps.turn.begin(origin);
    try {
      return await attemptTurnWithAuthRetry(text, abort, generation);
    } finally {
      deps.turn.end();
      clearTimeout(timer);
    }
  }

  function logIncoming(text: string, origin: TurnOrigin): void {
    if (origin.kind === 'kevin_telegram') {
      log(KEVIN_ACTOR, 'message', { text, source: origin.kind, messageId: origin.messageId });
      return;
    }
    log(SYSTEM_ACTOR, 'message', { text, source: origin.kind });
  }

  async function handleNow(text: string, origin: TurnOrigin): Promise<string> {
    logIncoming(text, origin);
    const outcome = await runTurn(text, origin);
    if (!outcome.ok && isAuthFailure(outcome)) {
      // The event carries no error text: the token is never logged, even redacted.
      log(LEON_ACTOR, 'error', { stage: 'claude_auth', message: 'Claude rejected the OAuth token' });
      return LEON_AUTH_REPLY;
    }
    if (!outcome.ok) {
      log(LEON_ACTOR, 'error', { stage: outcome.timedOut ? 'timeout' : 'turn', message: outcome.error });
      return outcome.timedOut ? LEON_TIMEOUT_REPLY : LEON_APOLOGY;
    }
    saveConversationSession(deps.db, MAIN_CONVERSATION, outcome.sessionId);
    const reply = deps.redactor.redact(outcome.reply);
    log(LEON_ACTOR, 'message', { text: reply });
    return reply;
  }

  // One turn at a time: the turn origin lives in a single slot (deps.turn).
  let previous: Promise<unknown> = Promise.resolve();
  return {
    handle(text, origin) {
      const next = previous.then(() => handleNow(text, origin));
      previous = next.catch(() => undefined);
      return next;
    },
  };
}

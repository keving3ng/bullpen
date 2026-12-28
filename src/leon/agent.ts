import { fastModeOffOptions } from '../runtime-settings.js';
import { fallbackOption } from '../sdk-query.js';
import type { DatabaseSync } from 'node:sqlite';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { Options, query, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { clearConversationSession, getConversationSession, saveConversationSession } from '../store/conversations.js';
import { appendEvent } from '../store/events.js';
import { fenceUntrusted } from '../untrusted.js';
import type { Redactor } from '../store/redact.js';
import { LEON_SYSTEM_PROMPT } from './persona.js';
import { bullpenStatusPreface, lastKevinMessageAt } from './status-preface.js';
import { LEON_ACTOR } from './tool-kit.js';
import { readForeignClaims } from './foreign-claims.js';
import type { ForeignClaimsRead, ForeignClaimsReader } from './foreign-claims.js';
import type { TurnContext, TurnOrigin } from './turn-context.js';
import { errorMessage } from '../errors.js';
import { SerialQueue, abortAfter } from '../async.js';
import { localClock } from '../clock.js';
import type { Shadow } from '../shadow/runner.js';
import { recordLiveCalls } from '../shadow/tools.js';
import type { ToolCall } from '../shadow/store.js';
import { roleModel } from '../model-roles.js';
import type { ModelSetting } from '../models.js';
import { advisorTally, logAdvisorUse } from '../shadow/advisor.js';
import { SHADOW_ADVISOR_MODEL, SHADOW_CANDIDATE_MODEL } from '../shadow/settings.js';

export const LEON_ADVISOR_TRIAL = { model: SHADOW_CANDIDATE_MODEL, advisorModel: SHADOW_ADVISOR_MODEL } as const;
export const LEON_MCP_SERVER = 'bullpen';
export const MAIN_CONVERSATION = 'main';
export const LEON_APOLOGY = 'Sorry, something went wrong on my side handling that. The details are in the event log.';
export const LEON_AUTH_REPLY =
  'My Claude login was rejected. Store a fresh token from `claude setup-token` (it starts with sk-ant-oat) in my secret store, then message me again.';
export const LEON_TIMEOUT_REPLY = 'Sorry, that took too long and I stopped. Try again or ask for less at once.';
export type LeonTurnFailure = 'timeout' | 'auth' | 'failed';

export class LeonTurnError extends Error {
  constructor(readonly reason: LeonTurnFailure, message: string) {
    super(message);
    this.name = 'LeonTurnError';
  }
}

export const LEON_TURN_TIMEOUT_MS = 10 * 60_000;
export const SYSTEM_TURN_TIMEOUT_MS = 5 * 60_000;
const MINUTE_MS = 60_000;

const OAUTH_SECRET_NAME = 'claude-oauth-token';
const AUTH_ERROR_PATTERN = /401|authenticate|invalid auth token|oauth_token/i;
const MCP_SERVER_VERSION = '1.0.0';
const KEVIN_ACTOR = 'kevin';
const SYSTEM_ACTOR = 'system';
const NO_RESULT_ERROR = 'query ended without a result message';
const TIMEOUT_ERROR = 'turn timed out';
const STALE_TOOL_CALL_ERROR = 'error: this tool call belongs to a turn that has ended; nothing was done';

export type QueryFn = (params: Parameters<typeof query>[0]) => AsyncIterable<SDKMessage>;

export interface LeonDeps {
  query: QueryFn;
  db: DatabaseSync;
  redactor: Redactor;
  tools: SdkMcpToolDefinition[];
  env: () => Record<string, string>;
  getSecret: (name: typeof OAUTH_SECRET_NAME) => Promise<string>;
  buildEnv: (oauthToken: string) => Record<string, string>;
  cwd: string;
  systemPrompt?: string;
  model?: ModelSetting;
  advisorModel?: string;
  pathToClaudeCodeExecutable?: string;
  turnTimeoutMs?: number;
  systemTurnTimeoutMs?: number;
  onRateLimit?: (info: unknown) => void;
  turn: TurnContext;
  tz?: string;
  projectNames?: readonly string[];
  foreignClaims?: ForeignClaimsReader;
  shadow?: Shadow;
}

export interface Leon {
  handle(text: string, origin: TurnOrigin): Promise<string>;
}

type TurnOutcome =
  | { ok: true; reply: string; sessionId: string; tokens: number; costUsd?: number }
  | { ok: false; error: string; timedOut: boolean; calledTools?: boolean };

function failedAfterCallingTools(outcome: TurnOutcome): boolean {
  return !outcome.ok && outcome.calledTools === true;
}

function isAuthFailure(outcome: TurnOutcome): boolean {
  return !outcome.ok && !outcome.timedOut && AUTH_ERROR_PATTERN.test(outcome.error);
}

export function leonAllowedTools(tools: SdkMcpToolDefinition[]): string[] {
  return tools.map((definition) => `mcp__${LEON_MCP_SERVER}__${definition.name}`);
}

type ToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;

export function bindToolsToTurn(tools: SdkMcpToolDefinition[], turn: TurnContext, generation: number): SdkMcpToolDefinition[] {
  return tools.map((definition) => ({
    ...definition,
    handler: async (...params: Parameters<SdkMcpToolDefinition['handler']>): Promise<ToolResult> => {
      if (!turn.isCurrent(generation)) return { content: [{ type: 'text', text: STALE_TOOL_CALL_ERROR }], isError: true };
      return turn.runFor(generation, () => definition.handler(...params));
    },
  }));
}

function leonSettings(deps: LeonDeps): Pick<Options, 'settings'> {
  const fastOff = fastModeOffOptions();
  if (deps.advisorModel === undefined) return fastOff;
  return { settings: { ...fastOff.settings, advisorModel: deps.advisorModel } };
}

function buildOptions(deps: LeonDeps, env: Record<string, string>, resume: string | undefined, abortController: AbortController, generation: number, liveCalls: ToolCall[]): Options {
  const tools = recordLiveCalls(bindToolsToTurn(deps.tools, deps.turn, generation), liveCalls);
  const model = deps.model ?? roleModel('leon');
  const options: Options = {
    abortController,
    systemPrompt: deps.systemPrompt ?? LEON_SYSTEM_PROMPT,
    ...model,
    ...fallbackOption(model.model),
    mcpServers: { [LEON_MCP_SERVER]: createSdkMcpServer({ name: LEON_MCP_SERVER, version: MCP_SERVER_VERSION, tools }) },
    allowedTools: leonAllowedTools(deps.tools),
    tools: [],
    permissionMode: 'dontAsk',
    settingSources: [],
    ...leonSettings(deps),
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
    return {
      ok: true, reply: message.result, sessionId: message.session_id, tokens: message.usage.input_tokens + message.usage.output_tokens,
      costUsd: message.total_cost_usd,
    };
  }
  const detail = message.subtype === 'success' ? message.result : message.errors.join('; ');
  return { ok: false, error: `${message.subtype}: ${detail}`, timedOut: false };
}

function reportRateLimit(deps: LeonDeps, message: SDKMessage): void {
  if (message.type !== 'rate_limit_event') return;
  deps.onRateLimit?.(message.rate_limit_info);
}

function callsTool(message: SDKMessage): boolean {
  return message.type === 'assistant' && message.message.content.some((block) => block.type === 'tool_use');
}

async function runQuery(deps: LeonDeps, env: Record<string, string>, prompt: string, resume: string | undefined, abort: AbortController, generation: number, liveCalls: ToolCall[]): Promise<TurnOutcome> {
  const seen = { calledTools: false };
  const outcome = await runQueryWatching(deps, env, prompt, resume, abort, generation, liveCalls, seen);
  if (outcome.ok || !seen.calledTools) return outcome;
  return { ...outcome, calledTools: true };
}

async function runQueryWatching(deps: LeonDeps, env: Record<string, string>, prompt: string, resume: string | undefined, abort: AbortController, generation: number, liveCalls: ToolCall[], seen: { calledTools: boolean }): Promise<TurnOutcome> {
  let outcome: TurnOutcome | undefined;
  const tally = deps.advisorModel === undefined ? undefined : advisorTally(deps.advisorModel);
  try {
    for await (const message of deps.query({ prompt, options: buildOptions(deps, env, resume, abort, generation, liveCalls) })) {
      reportRateLimit(deps, message);
      seen.calledTools ||= callsTool(message);
      tally?.see(message);
      outcome = outcomeFromResult(message) ?? outcome;
    }
    if (tally !== undefined) logAdvisorUse(deps.db, deps.redactor, LEON_ACTOR, 'leon_chat', tally.use());
  } catch (error) {
    if (abort.signal.aborted) return { ok: false, error: TIMEOUT_ERROR, timedOut: true };
    return { ok: false, error: errorMessage(error), timedOut: false };
  }
  if (outcome === undefined && abort.signal.aborted) return { ok: false, error: TIMEOUT_ERROR, timedOut: true };
  return outcome ?? { ok: false, error: NO_RESULT_ERROR, timedOut: false };
}

export const KEVIN_REPLY_FORMAT_REMINDER =
  'Reply format (Kevin reads this on his phone): first line is the answer in under 12 words. Then "- " bullets, one fact each, '
  + 'under 15 words. Blank line between sections. No **bold** or headings. Anything he must decide goes last under "Decision:", '
  + 'and for a choice call ask_kevin with the choices in its options field (buttons), never listed in the question text; '
  + 'several questions at once go in one ask_kevin_series, with no message about them before or after. '
  + 'After a tap ("Kevin tapped") that needs nothing more, reply exactly NO_REPLY: the tapped message is his acknowledgement.';

function newestEventId(db: DatabaseSync): number {
  return Number(db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events').get()?.['id'] ?? 0);
}

const TRAILING_SPACE = ' \t\r\n';

function lastAnsweringKevinMessageId(db: DatabaseSync): number {
  const row = db
    .prepare("SELECT MAX(id) AS id FROM events WHERE kind = 'message' AND actor = ? AND rtrim(COALESCE(json_extract(payload, '$.said'), json_extract(payload, '$.text'), ''), ?) NOT LIKE '%?'")
    .get(KEVIN_ACTOR, TRAILING_SPACE);
  return Number(row?.['id'] ?? 0);
}

export function pendingAskQuestions(db: DatabaseSync): string[] {
  const afterId = lastAnsweringKevinMessageId(db);
  const rows = db.prepare("SELECT payload FROM events WHERE kind = 'ask' AND id > ? ORDER BY id ASC").all(afterId);
  return rows.map((row) => String(JSON.parse(String(row['payload']))['question'] ?? '')).filter((question) => question !== '');
}

export function pendingGeneralAskCount(db: DatabaseSync): number {
  const afterId = lastAnsweringKevinMessageId(db);
  const rows = db.prepare("SELECT payload FROM events WHERE kind = 'ask' AND id > ? ORDER BY id ASC").all(afterId);
  return rows.filter((row) => {
    const payload = JSON.parse(String(row['payload'])) as Record<string, unknown>;
    return String(payload['question'] ?? '') !== '' && (typeof payload['ticket'] !== 'string' || payload['ticket'] === '');
  }).length;
}

export function pendingAsksPreface(db: DatabaseSync, _now: Date): string | undefined {
  const questions = pendingAskQuestions(db);
  if (questions.length === 0) return undefined;
  const list = questions.map((question) => `- ${question}`).join('\n');
  return `Questions you asked Kevin since his last message (his message may answer one):\n${fenceUntrusted('leon', list)}`;
}

export function createLeon(deps: LeonDeps): Leon {
  let currentEnv: () => Record<string, string> = deps.env;

  let liveCalls: ToolCall[] = [];

  function runLive(text: string, resume: string | undefined, abort: AbortController, generation: number): Promise<TurnOutcome> {
    liveCalls = [];
    return runQuery(deps, currentEnv(), text, resume, abort, generation, liveCalls);
  }

  function log(actor: string, kind: 'message' | 'error', payload: Record<string, unknown>): void {
    appendEvent(deps.db, deps.redactor, { actor, kind, payload });
  }

  async function attemptTurn(text: string, abort: AbortController, generation: number, isKevinTurn: boolean): Promise<TurnOutcome> {
    if (!isKevinTurn) return runLive(text, undefined, abort, generation);
    const resume = getConversationSession(deps.db, MAIN_CONVERSATION);
    const first = await runLive(text, resume, abort, generation);
    if (first.ok || first.timedOut || resume === undefined || isAuthFailure(first)) return first;
    if (failedAfterCallingTools(first)) return first;
    log(LEON_ACTOR, 'error', { stage: 'resume', session: resume, message: first.error });
    const fresh = await runLive(text, undefined, abort, generation);
    if (!fresh.ok) clearConversationSession(deps.db, MAIN_CONVERSATION);
    return fresh;
  }

  async function reloadEnv(): Promise<boolean> {
    try {
      const rebuilt = deps.buildEnv(await deps.getSecret(OAUTH_SECRET_NAME));
      currentEnv = () => rebuilt;
      return true;
    } catch (error) {
      log(LEON_ACTOR, 'error', { stage: 'claude_auth_reload', message: errorMessage(error) });
      return false;
    }
  }

  async function attemptTurnWithAuthRetry(text: string, abort: AbortController, generation: number, isKevinTurn: boolean): Promise<TurnOutcome> {
    const first = await attemptTurn(text, abort, generation, isKevinTurn);
    if (!isAuthFailure(first) || !(await reloadEnv()) || failedAfterCallingTools(first)) return first;
    return attemptTurn(text, abort, generation, isKevinTurn);
  }

  async function runTurn(text: string, origin: TurnOrigin): Promise<TurnOutcome> {
    const isKevinTurn = origin.kind === 'kevin_telegram';
    const timeoutMs = isKevinTurn ? (deps.turnTimeoutMs ?? LEON_TURN_TIMEOUT_MS) : (deps.systemTurnTimeoutMs ?? SYSTEM_TURN_TIMEOUT_MS);
    const { abort, cancel: cancelDeadline } = abortAfter(timeoutMs);
    const generation = deps.turn.begin(origin);
    try {
      const outcome = await attemptTurnWithAuthRetry(text, abort, generation, isKevinTurn);
      if (isKevinTurn && !outcome.ok && !outcome.timedOut && failedAfterCallingTools(outcome)) clearConversationSession(deps.db, MAIN_CONVERSATION);
      return outcome;
    } finally {
      deps.turn.end();
      cancelDeadline();
    }
  }

  function logIncoming(text: string, origin: TurnOrigin): void {
    if (origin.kind === 'kevin_telegram') {
      log(KEVIN_ACTOR, 'message', { text, said: origin.text, source: origin.kind, messageId: origin.messageId });
      return;
    }
    log(SYSTEM_ACTOR, 'message', { text, source: origin.kind, trigger: origin.kind });
  }

  function failedTurn(origin: TurnOrigin, reason: LeonTurnFailure, cannedReply: string): string {
    if (origin.kind === 'kevin_telegram') return cannedReply;
    throw new LeonTurnError(reason, `Leon ${origin.kind} turn failed (${reason})`);
  }

  async function foreignClaims(): Promise<ForeignClaimsRead> {
    if (deps.foreignClaims === undefined) return [];
    return readForeignClaims(deps.foreignClaims, (error) => {
      log(LEON_ACTOR, 'error', { stage: 'foreign_claims', message: errorMessage(error) });
    });
  }

  async function kevinTurnPrefaces(): Promise<string[]> {
    const prefaces: string[] = [];
    if (deps.projectNames !== undefined) {
      const kevinSince = lastKevinMessageAt(deps.db);
      prefaces.push(bullpenStatusPreface(deps.db, deps.projectNames, kevinSince, new Date(), await foreignClaims()));
    }
    const asks = pendingAsksPreface(deps.db, new Date());
    if (asks !== undefined) prefaces.push(asks);
    prefaces.push(KEVIN_REPLY_FORMAT_REMINDER);
    return prefaces;
  }

  function clockPreface(origin: TurnOrigin): string[] {
    if (deps.tz === undefined) return [];
    const limitMs = origin.kind === 'kevin_telegram' ? (deps.turnTimeoutMs ?? LEON_TURN_TIMEOUT_MS) : (deps.systemTurnTimeoutMs ?? SYSTEM_TURN_TIMEOUT_MS);
    return [`Now: ${localClock(new Date(), deps.tz)}. This turn stops after ${Math.round(limitMs / MINUTE_MS)} min.`];
  }

  async function handleNow(text: string, origin: TurnOrigin): Promise<string> {
    const prefaces = [...clockPreface(origin), ...(origin.kind === 'kevin_telegram' ? await kevinTurnPrefaces() : [])];
    logIncoming(text, origin);
    const prompt = [...prefaces, text].join('\n\n');
    const started = Date.now();
    const outcome = await runTurn(prompt, origin);
    const liveMs = Date.now() - started;
    if (!outcome.ok && isAuthFailure(outcome)) {
      log(LEON_ACTOR, 'error', { stage: 'claude_auth', message: 'Claude rejected the OAuth token' });
      return failedTurn(origin, 'auth', LEON_AUTH_REPLY);
    }
    if (!outcome.ok) {
      log(LEON_ACTOR, 'error', { stage: outcome.timedOut ? 'timeout' : 'turn', message: outcome.error });
      return outcome.timedOut ? failedTurn(origin, 'timeout', LEON_TIMEOUT_REPLY) : failedTurn(origin, 'failed', LEON_APOLOGY);
    }
    if (origin.kind === 'kevin_telegram') saveConversationSession(deps.db, MAIN_CONVERSATION, outcome.sessionId);
    const reply = deps.redactor.redact(outcome.reply);
    log(LEON_ACTOR, 'message', { text: reply });
    if (origin.kind === 'kevin_telegram') deps.shadow?.observe({ fn: 'leon_chat', prompt, reply, tools: liveCalls, tokens: outcome.tokens, ms: liveMs, costUsd: outcome.costUsd });
    return reply;
  }

  const turns = new SerialQueue();
  return {
    handle(text, origin) {
      const received = origin.kind === 'kevin_telegram' ? { ...origin, receivedAfterEvent: newestEventId(deps.db) } : origin;
      return turns.run(() => handleNow(text, received));
    },
  };
}

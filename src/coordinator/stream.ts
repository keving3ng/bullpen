import type { ModelTokens } from '../usage/usage-rows.js';
import type { NewEvent } from '../store/events.js';
import type { MessageUsage } from '../usage/token-cost.js';

export type RunOutcome =
  | { kind: 'ok' }
  | { kind: 'limit_hit'; resetsAt: number | undefined }
  /** BULLPEN-159: the API said the account's credit is used up (error `billing_error` or "credit balance is too low"). */
  | { kind: 'billing_exhausted'; message: string }
  | { kind: 'error'; message: string };

export type ParsedEvent = Pick<NewEvent, 'kind' | 'payload'>;
export type RateLimitStatus = 'allowed' | 'allowed_warning' | 'rejected';

export interface RateLimitSignal {
  status: RateLimitStatus;
  resetsAt?: number;
  rateLimitType?: string;
  utilization?: number;
  raw: unknown;
}

export interface StartedCommand {
  id: string | undefined;
  command: string;
  background: boolean;
}

export interface ParsedLine {
  events: ParsedEvent[];
  rateLimit?: RateLimitSignal;
  /** `costUsd` is the line's `total_cost_usd` (what this claude process spent) when it is a finite amount >= 0. */
  result?: { isError: boolean; message: string; costUsd: number | undefined; numTurns: number | undefined; tokens?: ResultTokens };
  /** BULLPEN-219: the claude process's session id, on any line that carries one. */
  sessionId?: string;
  /** True when an assistant or result line reports a rate-limit error (error "rate_limit" or api_error_status 429). */
  rateLimitError?: boolean;
  /** True when an assistant or result line reports a billing error (error "billing_error", or the credit-balance text). */
  billingError?: boolean;
  /** BULLPEN-172: the token usage of an assistant message, for pricing a run that never reports its cost. */
  assistantUsage?: MessageUsage;
  /** tool_use ids of subagent (Task/Agent) starts on this line. */
  subagentIds: string[];
  /** tool_use ids that received a tool_result on this line. */
  toolResultIds: string[];
  backgroundedIds: string[];
  /** BULLPEN-307: files an Edit, MultiEdit, Write or NotebookEdit tool_use on this line changes. */
  editedPaths: string[];
  startedCommands: StartedCommand[];
}

/** BULLPEN-219: a result line's token totals for the whole claude process, and the models it used. */
export interface ResultTokens {
  models: string[];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Each model's share, from `modelUsage`; empty when the line had only its top-level `usage`. */
  byModel: Record<string, ModelTokens>;
}

export interface RunCommands {
  testCommand: string[];
  /** Undefined for `push` and `none` projects: there is no deploy command to recognise. */
  deployCommand: string[] | undefined;
}

const MAX_COMMAND_CHARS = 200;
const MAX_MESSAGE_CHARS = 500;
const SUBAGENT_TOOL_NAMES = ['Task', 'Agent'];
const RATE_LIMIT_STATUSES: string[] = ['allowed', 'allowed_warning', 'rejected'];
const RATE_LIMIT_ERROR = 'rate_limit';
const BILLING_ERROR = 'billing_error';
const CREDIT_TOO_LOW = /credit balance is too low/i;
const HTTP_TOO_MANY_REQUESTS = 429;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A dollar amount: finite and not negative, else undefined (treated as unknown, never as free). */
function asCost(value: unknown): number | undefined {
  const cost = asNumber(value);
  return cost !== undefined && cost >= 0 ? cost : undefined;
}

function contentBlocks(line: JsonObject): JsonObject[] {
  const message = line['message'];
  if (!isObject(message)) return [];
  const content = message['content'];
  if (!Array.isArray(content)) return [];
  return content.filter(isObject);
}

function bashEvents(command: string, commands: RunCommands | undefined): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  const truncated = command.slice(0, MAX_COMMAND_CHARS);
  if (command.includes('git commit')) events.push({ kind: 'commit', payload: { command: truncated } });
  if (command.includes('git push')) events.push({ kind: 'push', payload: { command: truncated } });
  if (commands !== undefined) {
    // A docs project may configure no test command: an empty one would match every command.
    if (commands.testCommand.length > 0 && command.includes(commands.testCommand.join(' '))) {
      events.push({ kind: 'test', payload: { command: truncated } });
    }
    if (commands.deployCommand !== undefined && command.includes(commands.deployCommand.join(' '))) {
      events.push({ kind: 'deploy', payload: { command: truncated } });
    }
  }
  return events;
}

/** BULLPEN-307: the claude tools that change a file named in their input. */
const EDIT_TOOL_NAMES: readonly string[] = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'];

/** BULLPEN-430: the claude tools that start no command. Any other tool counts as one, so a run is not stopped inside it. */
const COMMANDLESS_TOOL_NAMES: readonly string[] = [...EDIT_TOOL_NAMES, 'Read', 'NotebookRead', 'Glob', 'Grep', 'LS', 'LSP', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskGet', 'TaskList', 'WebFetch', 'WebSearch', 'ToolSearch', 'BashOutput', 'TaskOutput'];

function startedCommandOf(name: string, block: JsonObject): StartedCommand | undefined {
  if (COMMANDLESS_TOOL_NAMES.includes(name)) return undefined;
  const input = isObject(block['input']) ? block['input'] : {};
  const command = asString(input['command']);
  const runsApart = command !== undefined && name !== 'Bash';
  return { id: asString(block['id']), command: command ?? name, background: runsApart || input['run_in_background'] === true };
}

function toolUseEvents(block: JsonObject, commands: RunCommands | undefined, parsed: ParsedLine): void {
  const name = asString(block['name']) ?? 'unknown';
  if (SUBAGENT_TOOL_NAMES.includes(name)) {
    parsed.events.push({ kind: 'subagent_start', payload: { name } });
    const id = asString(block['id']);
    if (id !== undefined) parsed.subagentIds.push(id);
    return;
  }
  const input = block['input'];
  const edited = EDIT_TOOL_NAMES.includes(name) && isObject(input) ? asString(input['file_path']) ?? asString(input['notebook_path']) : undefined;
  if (edited !== undefined) parsed.editedPaths.push(edited);
  const started = startedCommandOf(name, block);
  if (started !== undefined) parsed.startedCommands.push(started);
  const command = name === 'Bash' && isObject(input) ? asString(input['command']) : undefined;
  if (command === undefined) {
    parsed.events.push({ kind: 'tool_use', payload: { name } });
    return;
  }
  parsed.events.push({ kind: 'tool_use', payload: { name, command: command.slice(0, MAX_COMMAND_CHARS) } });
  parsed.events.push(...bashEvents(command, commands));
}

function asCount(value: unknown): number {
  return asNumber(value) ?? 0;
}

function parseMessageUsage(line: JsonObject): MessageUsage | undefined {
  const message = line['message'];
  if (!isObject(message)) return undefined;
  const messageId = asString(message['id']);
  const model = asString(message['model']);
  const usage = message['usage'];
  if (messageId === undefined || model === undefined || !isObject(usage)) return undefined;
  const written = isObject(usage['cache_creation']) ? usage['cache_creation'] : {};
  const write1h = asCount(written['ephemeral_1h_input_tokens']);
  const writeTotal = asCount(usage['cache_creation_input_tokens']);
  return {
    messageId,
    model,
    inputTokens: asCount(usage['input_tokens']),
    outputTokens: asCount(usage['output_tokens']),
    cacheReadTokens: asCount(usage['cache_read_input_tokens']),
    cacheWrite5mTokens: Math.max(writeTotal - write1h, 0),
    cacheWrite1hTokens: write1h,
  };
}

function parseAssistant(line: JsonObject, commands: RunCommands | undefined, parsed: ParsedLine): void {
  const usage = parseMessageUsage(line);
  if (usage !== undefined) parsed.assistantUsage = usage;
  if (line['error'] === RATE_LIMIT_ERROR) parsed.rateLimitError = true;
  if (line['error'] === BILLING_ERROR) parsed.billingError = true;
  for (const block of contentBlocks(line)) {
    if (block['type'] === 'tool_use') toolUseEvents(block, commands, parsed);
  }
}

const MOVED_TO_BACKGROUND = /\b(?:moved to|running in) the background\b|\brunning in background\b/;

function wasMovedToBackground(line: JsonObject, block: JsonObject): boolean {
  const result = line['tool_use_result'];
  if (isObject(result) && result['backgroundTaskId'] !== undefined) return true;
  return MOVED_TO_BACKGROUND.test(JSON.stringify(block['content'] ?? ''));
}

function parseUser(line: JsonObject, parsed: ParsedLine): void {
  for (const block of contentBlocks(line)) {
    const id = asString(block['tool_use_id']);
    if (block['type'] !== 'tool_result' || id === undefined) continue;
    parsed.toolResultIds.push(id);
    if (wasMovedToBackground(line, block)) parsed.backgroundedIds.push(id);
  }
}

function findUtilization(info: JsonObject, rateLimitType: string | undefined): number | undefined {
  const direct = asNumber(info['utilization']);
  if (direct !== undefined) return direct;
  const windows = info['unifiedWindows'];
  if (!isObject(windows) || rateLimitType === undefined) return undefined;
  const window = windows[rateLimitType];
  return isObject(window) ? asNumber(window['utilization']) : undefined;
}

function parseRateLimit(line: JsonObject, parsed: ParsedLine): void {
  const info = line['rate_limit_info'];
  if (!isObject(info)) return;
  const payload: JsonObject = { ...info };
  if (line['unifiedWindows'] !== undefined) payload['unifiedWindows'] = line['unifiedWindows'];
  parsed.events.push({ kind: 'usage', payload });

  const status = asString(info['status']);
  if (status === undefined || !RATE_LIMIT_STATUSES.includes(status)) return;
  const signal: RateLimitSignal = { status: status as RateLimitStatus, raw: payload };
  const resetsAt = asNumber(info['resetsAt']);
  const rateLimitType = asString(info['rateLimitType']);
  if (resetsAt !== undefined) signal.resetsAt = resetsAt;
  if (rateLimitType !== undefined) signal.rateLimitType = rateLimitType;
  const utilization = findUtilization(info, rateLimitType);
  if (utilization !== undefined) signal.utilization = utilization;
  parsed.rateLimit = signal;
}

/**
 * BULLPEN-219: the result line's tokens, summed over `modelUsage` (every model the process used, as its
 * `total_cost_usd` is) like the SDK workloads' rows; a line without `modelUsage` falls back to its top-level `usage`.
 */
function resultTokens(line: JsonObject): ResultTokens | undefined {
  const byModel = line['modelUsage'];
  if (isObject(byModel)) {
    const totals: ResultTokens = { models: Object.keys(byModel), inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, byModel: {} };
    for (const [model, usage] of Object.entries(byModel).filter((entry): entry is [string, JsonObject] => isObject(entry[1]))) {
      const share = {
        inputTokens: asCount(usage['inputTokens']), outputTokens: asCount(usage['outputTokens']),
        cacheReadTokens: asCount(usage['cacheReadInputTokens']), cacheWriteTokens: asCount(usage['cacheCreationInputTokens']),
      };
      totals.byModel[model] = share;
      totals.inputTokens += share.inputTokens;
      totals.outputTokens += share.outputTokens;
      totals.cacheReadTokens += share.cacheReadTokens;
      totals.cacheWriteTokens += share.cacheWriteTokens;
    }
    return totals;
  }
  const usage = line['usage'];
  if (!isObject(usage)) return undefined;
  return {
    models: [],
    inputTokens: asCount(usage['input_tokens']),
    outputTokens: asCount(usage['output_tokens']),
    cacheReadTokens: asCount(usage['cache_read_input_tokens']),
    cacheWriteTokens: asCount(usage['cache_creation_input_tokens']),
    byModel: {},
  };
}

function parseResult(line: JsonObject, parsed: ParsedLine): void {
  const isError = line['is_error'] === true;
  const text = asString(line['result']) ?? asString(line['subtype']) ?? 'unknown error';
  parsed.result = {
    isError,
    message: text.slice(0, MAX_MESSAGE_CHARS),
    costUsd: asCost(line['total_cost_usd']),
    numTurns: asCost(line['num_turns']),
  };
  const tokens = resultTokens(line);
  if (tokens !== undefined) parsed.result.tokens = tokens;
  if (line['api_error_status'] === HTTP_TOO_MANY_REQUESTS || line['error'] === RATE_LIMIT_ERROR) parsed.rateLimitError = true;
  if (line['error'] === BILLING_ERROR || (isError && CREDIT_TOO_LOW.test(text))) parsed.billingError = true;
}

export function parseStreamLine(line: string, commands?: RunCommands): ParsedLine {
  const parsed: ParsedLine = { events: [], subagentIds: [], toolResultIds: [], backgroundedIds: [], editedPaths: [], startedCommands: [] };
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    parsed.events.push({ kind: 'error', payload: { message: 'unparseable stream line', length: line.length } });
    return parsed;
  }
  if (!isObject(value)) {
    parsed.events.push({ kind: 'error', payload: { message: 'stream line is not an object' } });
    return parsed;
  }
  const sessionId = asString(value['session_id']);
  if (sessionId !== undefined) parsed.sessionId = sessionId;
  const type = value['type'];
  if (type === 'assistant') parseAssistant(value, commands, parsed);
  else if (type === 'user') parseUser(value, parsed);
  else if (type === 'rate_limit_event') parseRateLimit(value, parsed);
  else if (type === 'result') parseResult(value, parsed);
  return parsed;
}

export class OutcomeTracker {
  private limitHit = false;
  private billingError = false;
  /** resetsAt from the most recent rate_limit_event that carried one, whatever its status. */
  private lastResetsAt: number | undefined;
  private resultError: string | undefined;
  private readonly openSubagents = new Set<string>();

  /**
   * Records state from one parsed line. Returns extra events the stateless
   * parser cannot know about: a `subagent_stop` for each tool_result that
   * answers a previously seen subagent tool_use.
   */
  observe(p: ParsedLine, _rawLine: string): ParsedEvent[] {
    if (p.rateLimit?.resetsAt !== undefined) this.lastResetsAt = p.rateLimit.resetsAt;
    if (p.rateLimit?.status === 'rejected') this.limitHit = true;
    if (p.rateLimitError === true) this.limitHit = true;
    if (p.billingError === true) this.billingError = true;
    if (p.result?.isError === true) this.resultError = p.result.message;
    for (const id of p.subagentIds) this.openSubagents.add(id);
    const stops: ParsedEvent[] = [];
    for (const id of p.toolResultIds) {
      if (this.openSubagents.delete(id)) stops.push({ kind: 'subagent_stop', payload: {} });
    }
    return stops;
  }

  /** `offSubscription` (BULLPEN-159): only a run on the API credit or OpenRouter reads a billing error as billing_exhausted. */
  outcome(exitCode: number, offSubscription = false): RunOutcome {
    if (offSubscription && this.billingError) return { kind: 'billing_exhausted', message: this.resultError ?? 'billing error' };
    if (this.limitHit) return { kind: 'limit_hit', resetsAt: this.lastResetsAt };
    if (this.resultError !== undefined) return { kind: 'error', message: this.resultError };
    if (exitCode !== 0) return { kind: 'error', message: `claude exited with code ${exitCode}` };
    return { kind: 'ok' };
  }
}

import type { ModelTokens } from '../usage/usage-rows.js';
import type { NewEvent } from '../store/events.js';
import type { MessageUsage } from '../usage/token-cost.js';
import { maskCommandSecrets } from '../web/command-mask.js';
import { isCreditTooLowText, isSpendLimitText } from '../usage/overflow-refusal.js';

export type RunOutcome =
  | { kind: 'ok' }
  | { kind: 'limit_hit'; resetsAt: number | undefined }
  | { kind: 'billing_exhausted'; message: string }
  | { kind: 'spend_limit'; message: string }
  | { kind: 'error'; message: string };

export type ParsedEvent = Pick<NewEvent, 'kind' | 'payload'>;
export type RateLimitStatus = 'allowed' | 'allowed_warning' | 'rejected';

export interface RateLimitSignal {
  status: RateLimitStatus;
  resetsAt?: number;
  rateLimitType?: string;
  utilization?: number;
  windows: WindowSignal[];
  raw: unknown;
}

export interface WindowSignal {
  type: string;
  resetsAt?: number;
  rejected: boolean;
}

export interface StartedCommand {
  id: string | undefined;
  command: string;
  background: boolean;
}

export interface ToolResult {
  id: string;
  isError: boolean;
  text: string;
}

export interface BackgroundEnd {
  id: string;
  exitCode: number | undefined;
  outputFile: string | undefined;
}

export interface ParsedLine {
  events: ParsedEvent[];
  rateLimit?: RateLimitSignal;
  result?: { isError: boolean; message: string; costUsd: number | undefined; numTurns: number | undefined; tokens?: ResultTokens };
  sessionId?: string;
  rateLimitError?: boolean;
  billingError?: boolean;
  spendLimitError?: boolean;
  assistantUsage?: MessageUsage;
  startTools?: string[];
  callTokens?: CallTokens;
  subagentIds: string[];
  toolResultIds: string[];
  toolResults: ToolResult[];
  backgroundedIds: string[];
  backgroundEnds: BackgroundEnd[];
  editedPaths: string[];
  readFiles: Array<{ id: string; path: string }>;
  startedCommands: StartedCommand[];
}

export interface CallTokens {
  inputTokens: number | null;
  cacheWriteTokens: number | null;
  cacheReadTokens: number | null;
}

export interface ResultTokens {
  models: string[];
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  byModel: Record<string, ModelTokens>;
}

export interface RunCommands {
  testCommand: string[];
  deployCommand: string[] | undefined;
}

const MAX_COMMAND_CHARS = 200;
const MAX_MESSAGE_CHARS = 500;
const SUBAGENT_TOOL_NAMES = ['Task', 'Agent'];
const RATE_LIMIT_STATUSES: string[] = ['allowed', 'allowed_warning', 'rejected'];
const RATE_LIMIT_ERROR = 'rate_limit';
const BILLING_ERROR = 'billing_error';
const SYNTHETIC_MODEL = '<synthetic>';
const HTTP_TOO_MANY_REQUESTS = 429;
const FIVE_HOUR_TYPE = 'five_hour';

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

function asNonNegative(value: unknown): number | undefined {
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

function shownCommand(command: string): string {
  return maskCommandSecrets(command).slice(0, MAX_COMMAND_CHARS);
}

function bashEvents(command: string, commands: RunCommands | undefined): ParsedEvent[] {
  const events: ParsedEvent[] = [];
  const shown = shownCommand(command);
  if (command.includes('git commit')) events.push({ kind: 'commit', payload: { command: shown } });
  if (command.includes('git push')) events.push({ kind: 'push', payload: { command: shown } });
  if (commands !== undefined) {
    if (commands.testCommand.length > 0 && command.includes(commands.testCommand.join(' '))) {
      events.push({ kind: 'test', payload: { command: shown } });
    }
    if (commands.deployCommand !== undefined && command.includes(commands.deployCommand.join(' '))) {
      events.push({ kind: 'deploy', payload: { command: shown } });
    }
  }
  return events;
}

const EDIT_TOOL_NAMES: readonly string[] = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'];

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
  const id = asString(block['id']);
  const call = { name, ...(id === undefined ? {} : { callId: id }) };
  if (SUBAGENT_TOOL_NAMES.includes(name)) {
    parsed.events.push({ kind: 'subagent_start', payload: call });
    if (id !== undefined) parsed.subagentIds.push(id);
    return;
  }
  const input = block['input'];
  const edited = EDIT_TOOL_NAMES.includes(name) && isObject(input) ? asString(input['file_path']) ?? asString(input['notebook_path']) : undefined;
  if (edited !== undefined) parsed.editedPaths.push(edited);
  const read = name === 'Read' && isObject(input) ? asString(input['file_path']) : undefined;
  if (read !== undefined && id !== undefined) parsed.readFiles.push({ id, path: read });
  const started = startedCommandOf(name, block);
  if (started !== undefined) parsed.startedCommands.push(started);
  const command = name === 'Bash' && isObject(input) ? asString(input['command']) : undefined;
  if (command === undefined) {
    parsed.events.push({ kind: 'tool_use', payload: call });
    return;
  }
  parsed.events.push({ kind: 'tool_use', payload: { ...call, command: shownCommand(command) } });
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

function parseStart(line: JsonObject, parsed: ParsedLine): void {
  const tools = line['tools'];
  if (Array.isArray(tools) && tools.every((tool) => typeof tool === 'string')) parsed.startTools = tools;
}

function parseCallTokens(line: JsonObject): CallTokens | undefined {
  const message = isObject(line['message']) ? line['message'] : {};
  if (line['error'] !== undefined || message['model'] === SYNTHETIC_MODEL) return undefined;
  const usage = isObject(message['usage']) ? message['usage'] : {};
  return {
    inputTokens: asNonNegative(usage['input_tokens']) ?? null,
    cacheWriteTokens: asNonNegative(usage['cache_creation_input_tokens']) ?? null,
    cacheReadTokens: asNonNegative(usage['cache_read_input_tokens']) ?? null,
  };
}

function parseAssistant(line: JsonObject, commands: RunCommands | undefined, parsed: ParsedLine): void {
  const usage = parseMessageUsage(line);
  if (usage !== undefined) parsed.assistantUsage = usage;
  const callTokens = parseCallTokens(line);
  if (callTokens !== undefined) parsed.callTokens = callTokens;
  if (line['error'] === RATE_LIMIT_ERROR) parsed.rateLimitError = true;
  if (line['error'] === BILLING_ERROR) parsed.billingError = true;
  if (line['error'] !== undefined && isSpendLimitText(resultText(contentBlocks(line)))) parsed.spendLimitError = true;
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

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(isObject).map((part) => asString(part['text']) ?? '').join('\n');
}

function parseUser(line: JsonObject, parsed: ParsedLine): void {
  for (const block of contentBlocks(line)) {
    const id = asString(block['tool_use_id']);
    if (block['type'] !== 'tool_result' || id === undefined) continue;
    parsed.toolResultIds.push(id);
    parsed.toolResults.push({ id, isError: block['is_error'] === true, text: resultText(block['content']) });
    if (wasMovedToBackground(line, block)) parsed.backgroundedIds.push(id);
  }
}

const BACKGROUND_EXIT: ReadonlyMap<unknown, RegExp> = new Map([['completed', / completed \(exit code (\d+)\)$/], ['failed', / failed with exit code (\d+)$/]]);

function parseTaskEnd(line: JsonObject, parsed: ParsedLine): void {
  const id = asString(line['tool_use_id']);
  if (id === undefined) return;
  const code = BACKGROUND_EXIT.get(line['status'])?.exec(asString(line['summary']) ?? '')?.[1];
  parsed.backgroundEnds.push({ id, exitCode: code === undefined ? undefined : Number(code), outputFile: asString(line['output_file']) });
}

function findUtilization(info: JsonObject, rateLimitType: string | undefined): number | undefined {
  const direct = asNumber(info['utilization']);
  if (direct !== undefined) return direct;
  const windows = info['unifiedWindows'];
  if (!isObject(windows) || rateLimitType === undefined) return undefined;
  const window = windows[rateLimitType];
  return isObject(window) ? asNumber(window['utilization']) : undefined;
}

function unifiedSignals(payload: JsonObject): WindowSignal[] {
  const windows = payload['unifiedWindows'];
  if (!isObject(windows)) return [];
  return Object.entries(windows).filter((entry): entry is [string, JsonObject] => isObject(entry[1])).map(([type, window]) => {
    const resetsAt = asNumber(window['resetsAt']);
    return { type, rejected: window['status'] === 'rejected', ...(resetsAt === undefined ? {} : { resetsAt }) };
  });
}

function parseRateLimit(line: JsonObject, parsed: ParsedLine): void {
  const info = line['rate_limit_info'];
  if (!isObject(info)) return;
  const payload: JsonObject = { ...info };
  if (line['unifiedWindows'] !== undefined) payload['unifiedWindows'] = line['unifiedWindows'];
  parsed.events.push({ kind: 'usage', payload });

  const status = asString(info['status']);
  if (status === undefined || !RATE_LIMIT_STATUSES.includes(status)) return;
  const signal: RateLimitSignal = { status: status as RateLimitStatus, windows: unifiedSignals(payload), raw: payload };
  const resetsAt = asNumber(info['resetsAt']);
  const rateLimitType = asString(info['rateLimitType']);
  if (resetsAt !== undefined) signal.resetsAt = resetsAt;
  if (rateLimitType !== undefined) signal.rateLimitType = rateLimitType;
  const utilization = findUtilization(info, rateLimitType);
  if (utilization !== undefined) signal.utilization = utilization;
  parsed.rateLimit = signal;
}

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
    costUsd: asNonNegative(line['total_cost_usd']),
    numTurns: asNonNegative(line['num_turns']),
  };
  const tokens = resultTokens(line);
  if (tokens !== undefined) parsed.result.tokens = tokens;
  if (line['api_error_status'] === HTTP_TOO_MANY_REQUESTS || line['error'] === RATE_LIMIT_ERROR) parsed.rateLimitError = true;
  if (line['error'] === BILLING_ERROR || (isError && isCreditTooLowText(text))) parsed.billingError = true;
  if (isError && isSpendLimitText(`${text} ${JSON.stringify(line['errors'] ?? [])}`)) parsed.spendLimitError = true;
}

export function parseStreamLine(line: string, commands?: RunCommands): ParsedLine {
  const parsed: ParsedLine = { events: [], subagentIds: [], toolResultIds: [], toolResults: [], backgroundedIds: [], backgroundEnds: [], editedPaths: [], readFiles: [], startedCommands: [] };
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
  else if (type === 'system' && value['subtype'] === 'init') parseStart(value, parsed);
  else if (type === 'system' && value['subtype'] === 'task_notification') parseTaskEnd(value, parsed);
  return parsed;
}

export class OutcomeTracker {
  private limitHit = false;
  private billingError = false;
  private spendLimitError = false;
  private readonly resets = new Map<string, number>();
  private readonly rejected = new Set<string>();
  private resultError: string | undefined;
  private readonly openSubagents = new Set<string>();

  observe(p: ParsedLine, _rawLine: string): ParsedEvent[] {
    if (p.rateLimit !== undefined) this.observeRateLimit(p.rateLimit);
    if (p.rateLimitError === true) this.limitHit = true;
    if (p.billingError === true) this.billingError = true;
    if (p.spendLimitError === true) this.spendLimitError = true;
    if (p.result?.isError === true) this.resultError = p.result.message;
    for (const id of p.subagentIds) this.openSubagents.add(id);
    const stops: ParsedEvent[] = [];
    for (const id of p.toolResultIds) {
      if (this.openSubagents.delete(id)) stops.push({ kind: 'subagent_stop', payload: {} });
    }
    return stops;
  }

  private observeRateLimit(signal: RateLimitSignal): void {
    for (const window of signal.windows) this.observeWindow(window);
    const resetsAt = signal.resetsAt === undefined ? {} : { resetsAt: signal.resetsAt };
    this.observeWindow({ type: signal.rateLimitType ?? '', rejected: signal.status === 'rejected', ...resetsAt });
    if (signal.status === 'rejected') this.limitHit = true;
  }

  private observeWindow(window: WindowSignal): void {
    if (window.resetsAt !== undefined) this.resets.set(window.type, window.resetsAt);
    if (window.rejected) this.rejected.add(window.type);
  }

  private limitResetsAt(): number | undefined {
    if (this.rejected.size === 0) return this.resets.get(FIVE_HOUR_TYPE);
    const known = [...this.rejected].flatMap((type) => this.resets.get(type) ?? []);
    return known.length === 0 ? undefined : Math.max(...known);
  }

  outcome(exitCode: number, offSubscription = false): RunOutcome {
    if (offSubscription && this.billingError) return { kind: 'billing_exhausted', message: this.resultError ?? 'billing error' };
    if (offSubscription && this.spendLimitError) return { kind: 'spend_limit', message: this.resultError ?? 'spend limit reached' };
    if (this.limitHit) return { kind: 'limit_hit', resetsAt: this.limitResetsAt() };
    if (this.resultError !== undefined) return { kind: 'error', message: this.resultError };
    if (exitCode !== 0) return { kind: 'error', message: `claude exited with code ${exitCode}` };
    return { kind: 'ok' };
  }
}

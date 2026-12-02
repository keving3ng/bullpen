import type { DatabaseSync } from 'node:sqlite';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { Options, query, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { getConversationSession, saveConversationSession } from '../store/conversations.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { LEON_SYSTEM_PROMPT } from './persona.js';
import { LEON_ACTOR } from './tool-kit.js';

export const LEON_MODEL = 'claude-opus-5-5';
export const LEON_MCP_SERVER = 'bullpen';
export const MAIN_CONVERSATION = 'main';
export const LEON_APOLOGY = 'Sorry, something went wrong on my side handling that. The details are in the event log.';

const MCP_SERVER_VERSION = '1.0.0';
const KEVIN_ACTOR = 'kevin';
const NO_RESULT_ERROR = 'query ended without a result message';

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
  /** Exactly the environment main provides (CLAUDE_CODE_OAUTH_TOKEN, PATH, HOME). It replaces the subprocess env. */
  env: Record<string, string>;
  /** Working directory for the Claude Code process: the Bullpen data dir. */
  cwd: string;
  model?: string;
  pathToClaudeCodeExecutable?: string;
}

export interface Leon {
  handle(text: string, source: 'telegram'): Promise<string>;
}

type TurnOutcome =
  | { ok: true; reply: string; sessionId: string }
  | { ok: false; error: string; initialized: boolean };

export function leonAllowedTools(tools: SdkMcpToolDefinition[]): string[] {
  return tools.map((definition) => `mcp__${LEON_MCP_SERVER}__${definition.name}`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildOptions(deps: LeonDeps, resume: string | undefined): Options {
  const options: Options = {
    systemPrompt: LEON_SYSTEM_PROMPT,
    model: deps.model ?? LEON_MODEL,
    // A fresh server instance per turn: an in-process MCP server binds to one transport.
    mcpServers: { [LEON_MCP_SERVER]: createSdkMcpServer({ name: LEON_MCP_SERVER, version: MCP_SERVER_VERSION, tools: deps.tools }) },
    allowedTools: leonAllowedTools(deps.tools),
    tools: [],
    permissionMode: 'dontAsk',
    settingSources: [],
    cwd: deps.cwd,
    env: deps.env,
  };
  if (resume !== undefined) options.resume = resume;
  if (deps.pathToClaudeCodeExecutable !== undefined) options.pathToClaudeCodeExecutable = deps.pathToClaudeCodeExecutable;
  return options;
}

function isInitMessage(message: SDKMessage): boolean {
  return message.type === 'system' && message.subtype === 'init';
}

function outcomeFromResult(message: SDKMessage, initialized: boolean): TurnOutcome | undefined {
  if (message.type !== 'result') return undefined;
  if (message.subtype === 'success' && !message.is_error) {
    return { ok: true, reply: message.result, sessionId: message.session_id };
  }
  const detail = message.subtype === 'success' ? message.result : message.errors.join('; ');
  return { ok: false, error: `${message.subtype}: ${detail}`, initialized };
}

/** Runs one SDK query to completion; never throws. */
async function runQuery(deps: LeonDeps, prompt: string, resume: string | undefined): Promise<TurnOutcome> {
  let initialized = false;
  let outcome: TurnOutcome | undefined;
  try {
    for await (const message of deps.query({ prompt, options: buildOptions(deps, resume) })) {
      initialized = initialized || isInitMessage(message);
      outcome = outcomeFromResult(message, initialized) ?? outcome;
    }
  } catch (error) {
    return { ok: false, error: messageOf(error), initialized };
  }
  return outcome ?? { ok: false, error: NO_RESULT_ERROR, initialized };
}

export function createLeon(deps: LeonDeps): Leon {
  function log(actor: string, kind: 'message' | 'error', payload: Record<string, unknown>): void {
    appendEvent(deps.db, deps.redactor, { actor, kind, payload });
  }

  /**
   * Resumes the stored session. A resumed run that fails before the session initialized
   * (no system/init message) is taken to mean the session is gone, so it is retried once
   * as a fresh session. Failures after init (API errors and the like) are not retried.
   */
  async function runTurn(text: string): Promise<TurnOutcome> {
    const resume = getConversationSession(deps.db, MAIN_CONVERSATION);
    const first = await runQuery(deps, text, resume);
    if (first.ok || resume === undefined || first.initialized) return first;
    log(LEON_ACTOR, 'error', { stage: 'resume', session: resume, message: first.error });
    return runQuery(deps, text, undefined);
  }

  return {
    async handle(text, source) {
      log(KEVIN_ACTOR, 'message', { text, source });
      const outcome = await runTurn(text);
      if (!outcome.ok) {
        log(LEON_ACTOR, 'error', { stage: 'turn', message: outcome.error });
        return LEON_APOLOGY;
      }
      saveConversationSession(deps.db, MAIN_CONVERSATION, outcome.sessionId);
      const reply = deps.redactor.redact(outcome.reply);
      log(LEON_ACTOR, 'message', { text: reply });
      return reply;
    },
  };
}

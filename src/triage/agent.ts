import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { McpSdkServerConfigWithInstance, Options, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { QueryFn } from '../leon/agent.js';
import { SUBMIT_DECISION_SHAPE } from './decision.js';
import { TRIAGE_SYSTEM_PROMPT } from './prompt.js';

/**
 * One triage query per ticket: a fresh, unsaved SDK session on a cheap model whose only tool is
 * submit_decision. It has no built-in tools (no shell, files or web), no settings files and no
 * credentials beyond the OAuth token. What it submits is untrusted and validated by code (decision.ts).
 */

export const TRIAGE_MODEL = 'claude-haiku-5-5';
export const TRIAGE_MAX_TURNS = 4;
export const TRIAGE_TIMEOUT_MS = 2 * 60_000;
export const TRIAGE_MCP_SERVER = 'bullpen-triage';
export const TRIAGE_TOOL_NAMES = ['submit_decision'] as const;
const MCP_SERVER_VERSION = '1.0.0';
const STALE_TOOL_CALL_ERROR = 'error: this triage has ended; nothing was done';
const ALREADY_SUBMITTED_ERROR = 'error: a decision was already submitted; stop now';
const RECEIVED_TEXT = 'decision received. Stop now.';
const TIMEOUT_ERROR = 'triage query timed out';
const SUBMIT_DECISION_SCHEMA = z.object(SUBMIT_DECISION_SHAPE);

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;

export interface TriageQueryDeps {
  query: QueryFn;
  /** Builds the in-process MCP server; tests capture the tool here. */
  buildServer?: (tools: SdkMcpToolDefinition[]) => McpSdkServerConfigWithInstance;
}

/** What one query produced: the raw submission (untrusted, unvalidated) and why the query failed, if it did. */
export interface TriageQueryResult {
  submitted: unknown;
  failure: string | undefined;
}

/** Decides one ticket from its prompt (runTriageQuery with its deps bound). */
export type DecideTicket = (prompt: string) => Promise<TriageQueryResult>;

interface QuerySession {
  open: boolean;
  submitted: unknown;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/** Checks the shape only, so the model can correct a malformed call; the meaning is checked by code later. */
function submitHandler(session: QuerySession): SdkMcpToolDefinition['handler'] {
  return async (args: unknown): Promise<CallToolResult> => {
    if (!session.open) return errorResult(STALE_TOOL_CALL_ERROR);
    if (session.submitted !== undefined) return errorResult(ALREADY_SUBMITTED_ERROR);
    const parsed = SUBMIT_DECISION_SCHEMA.safeParse(args);
    if (!parsed.success) return errorResult(`error: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
    session.submitted = args;
    return { content: [{ type: 'text', text: RECEIVED_TEXT }] };
  };
}

export function buildTriageTools(session: QuerySession): SdkMcpToolDefinition[] {
  return [{
    name: 'submit_decision',
    description: 'Submit your one decision for this ticket: action ready, duplicate (with duplicate_of) or blocked (with question and 2-4 options), plus any fields you can fill.',
    inputSchema: SUBMIT_DECISION_SHAPE,
    handler: submitHandler(session),
  }];
}

function defaultServer(tools: SdkMcpToolDefinition[]): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({ name: TRIAGE_MCP_SERVER, version: MCP_SERVER_VERSION, tools });
}

function triageOptions(deps: TriageQueryDeps, tools: SdkMcpToolDefinition[], abort: AbortController): Options {
  const buildServer = deps.buildServer ?? defaultServer;
  return {
    abortController: abort,
    systemPrompt: TRIAGE_SYSTEM_PROMPT,
    model: TRIAGE_MODEL,
    maxTurns: TRIAGE_MAX_TURNS,
    mcpServers: { [TRIAGE_MCP_SERVER]: buildServer(tools) },
    allowedTools: TRIAGE_TOOL_NAMES.map((name) => `mcp__${TRIAGE_MCP_SERVER}__${name}`),
    tools: [],
    permissionMode: 'dontAsk',
    settingSources: [],
    persistSession: false,
  };
}

function failureOf(message: SDKMessage): string | undefined {
  if (message.type !== 'result') return undefined;
  if (message.subtype === 'success' && !message.is_error) return undefined;
  return message.subtype === 'success' ? message.result : `${message.subtype}: ${message.errors.join('; ')}`;
}

async function consumeQuery(deps: TriageQueryDeps, prompt: string, tools: SdkMcpToolDefinition[], abort: AbortController): Promise<string | undefined> {
  let failure: string | undefined;
  try {
    for await (const message of deps.query({ prompt, options: triageOptions(deps, tools, abort) })) {
      failure = failureOf(message) ?? failure;
    }
  } catch (error) {
    return abort.signal.aborted ? TIMEOUT_ERROR : messageOf(error);
  }
  return failure;
}

/** Runs one triage query (TRIAGE_TIMEOUT_MS limit). Never throws. */
export async function runTriageQuery(deps: TriageQueryDeps, prompt: string): Promise<TriageQueryResult> {
  const session: QuerySession = { open: true, submitted: undefined };
  const tools = buildTriageTools(session);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TRIAGE_TIMEOUT_MS);
  timer.unref();
  let failure: string | undefined;
  try {
    failure = await consumeQuery(deps, prompt, tools, abort);
  } finally {
    session.open = false;
    clearTimeout(timer);
  }
  return { submitted: session.submitted, failure };
}

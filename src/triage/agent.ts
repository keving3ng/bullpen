import type { McpSdkServerConfigWithInstance, Options, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { QueryFn } from '../leon/agent.js';
import { SUBMIT_DECISION_SHAPE } from './decision.js';
import { TRIAGE_SYSTEM_PROMPT } from './prompt.js';
import { consumeQuery, isolatedOptions } from '../sdk-query.js';
import { abortAfter } from '../async.js';
import { HAIKU } from '../models.js';
import type { ModelSetting } from '../models.js';

export const TRIAGE_MODEL: ModelSetting = { model: HAIKU, effort: 'medium' };
export const TRIAGE_MAX_TURNS = 4;
export const TRIAGE_TIMEOUT_MS = 2 * 60_000;
export const TRIAGE_MCP_SERVER = 'bullpen-triage';
export const TRIAGE_TOOL_NAMES = ['submit_decision'] as const;
const STALE_TOOL_CALL_ERROR = 'error: this triage has ended; nothing was done';
const ALREADY_SUBMITTED_ERROR = 'error: a decision was already submitted; stop now';
const RECEIVED_TEXT = 'decision received. Stop now.';
const TIMEOUT_ERROR = 'triage query timed out';
const SUBMIT_DECISION_SCHEMA = z.object(SUBMIT_DECISION_SHAPE);

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;

export interface TriageQueryDeps {
  query: QueryFn;
  buildServer?: (tools: SdkMcpToolDefinition[]) => McpSdkServerConfigWithInstance;
}

export interface TriageQueryResult {
  submitted: unknown;
  failure: string | undefined;
}

export type DecideTicket = (prompt: string) => Promise<TriageQueryResult>;

interface QuerySession {
  open: boolean;
  submitted: unknown;
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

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

function triageOptions(deps: TriageQueryDeps, tools: SdkMcpToolDefinition[], abort: AbortController): Options {
  return isolatedOptions({
    abort, systemPrompt: TRIAGE_SYSTEM_PROMPT, model: TRIAGE_MODEL, maxTurns: TRIAGE_MAX_TURNS, serverName: TRIAGE_MCP_SERVER,
    tools, toolNames: TRIAGE_TOOL_NAMES, buildServer: deps.buildServer,
  });
}

export async function runTriageQuery(deps: TriageQueryDeps, prompt: string): Promise<TriageQueryResult> {
  const session: QuerySession = { open: true, submitted: undefined };
  const tools = buildTriageTools(session);
  const { abort, cancel: cancelDeadline } = abortAfter(TRIAGE_TIMEOUT_MS);
  let failure: string | undefined;
  try {
    failure = await consumeQuery(deps.query, { prompt, options: triageOptions(deps, tools, abort) }, TIMEOUT_ERROR);
  } finally {
    session.open = false;
    cancelDeadline();
  }
  return { submitted: session.submitted, failure };
}

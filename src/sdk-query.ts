import { fastModeOffOptions } from './runtime-settings.js';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { McpSdkServerConfigWithInstance, Options, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn } from './leon/agent.js';
import { errorMessage } from './errors.js';
import { fallbackFor, noSonnet } from './models.js';
import type { ModelSetting } from './models.js';

/**
 * BULLPEN-135: what the triage, blog, audit and shadow queries share. Each is a fresh, unsaved SDK session with no
 * built-in tools, no settings files and no resume; the only tools are the caller's own in-process MCP server. Each
 * caller still owns its prompt, model, tool list, timeout and error text.
 */

const MCP_SERVER_VERSION = '1.0.0';

export type BuildServer = (tools: SdkMcpToolDefinition[]) => McpSdkServerConfigWithInstance;

export interface IsolatedQuery {
  abort: AbortController;
  systemPrompt: string;
  /** BULLPEN-173: model and effort together; a Sonnet model throws. */
  model: ModelSetting;
  maxTurns: number;
  serverName: string;
  tools: SdkMcpToolDefinition[];
  /** Tool names the model may call; each is allowed as `mcp__<server>__<name>`. */
  toolNames: readonly string[];
  /** Replaces the in-process server builder (tests capture the tools here). */
  buildServer?: BuildServer;
  /** Options only some callers set (a budget cap, settings, cwd, env). */
  extra?: Partial<Options>;
}

/** The in-process MCP server for one query's tools. */
export function defaultServer(serverName: string, tools: SdkMcpToolDefinition[]): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({ name: serverName, version: MCP_SERVER_VERSION, tools });
}

export function fallbackOption(model: string): Pick<Options, 'fallbackModel'> {
  const fallback = fallbackFor(model);
  return fallback === undefined ? {} : { fallbackModel: fallback };
}

/** SDK options for a fresh, unsaved session whose only tools are `query.tools`. */
export function isolatedOptions(query: IsolatedQuery): Options {
  const { model, effort } = noSonnet(query.model);
  const buildServer = query.buildServer ?? ((tools: SdkMcpToolDefinition[]) => defaultServer(query.serverName, tools));
  return {
    abortController: query.abort,
    systemPrompt: query.systemPrompt,
    model,
    ...fallbackOption(model),
    effort,
    maxTurns: query.maxTurns,
    mcpServers: { [query.serverName]: buildServer(query.tools) },
    allowedTools: query.toolNames.map((name) => `mcp__${query.serverName}__${name}`),
    tools: [],
    permissionMode: 'dontAsk',
    settingSources: [],
    persistSession: false,
    ...fastModeOffOptions(),
    ...query.extra,
  };
}

/** Why a result message says the query failed, or undefined for any other message or a success. */
export function failureOf(message: SDKMessage): string | undefined {
  if (message.type !== 'result') return undefined;
  if (message.subtype === 'success' && !message.is_error) return undefined;
  return message.subtype === 'success' ? message.result : `${message.subtype}: ${message.errors.join('; ')}`;
}

/**
 * Runs the query to its end and returns why it failed, or undefined. Never throws: a throw becomes `timeoutError`
 * when the abort fired, else the error's message. `onMessage` sees every message (usage counting and the like).
 */
export async function consumeQuery(
  query: QueryFn,
  request: { prompt: string; options: Options },
  timeoutError: string,
  onMessage?: (message: SDKMessage) => void,
): Promise<string | undefined> {
  let failure: string | undefined;
  try {
    for await (const message of query(request)) {
      failure = failureOf(message) ?? failure;
      onMessage?.(message);
    }
  } catch (error) {
    return request.options.abortController?.signal.aborted === true ? timeoutError : errorMessage(error);
  }
  return failure;
}

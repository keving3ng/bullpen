import { fastModeOffOptions } from './runtime-settings.js';
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk';
import type { McpSdkServerConfigWithInstance, Options, SDKMessage, SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn } from './leon/agent.js';
import { errorMessage } from './errors.js';
import { fallbackFor } from './models.js';
import type { ModelSetting } from './models.js';

const MCP_SERVER_VERSION = '1.0.0';

export type BuildServer = (tools: SdkMcpToolDefinition[]) => McpSdkServerConfigWithInstance;

export interface IsolatedQuery {
  abort: AbortController;
  systemPrompt: string;
  model: ModelSetting;
  maxTurns: number;
  serverName: string;
  tools: SdkMcpToolDefinition[];
  toolNames: readonly string[];
  buildServer?: BuildServer;
  extra?: Partial<Options>;
}

export function defaultServer(serverName: string, tools: SdkMcpToolDefinition[]): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({ name: serverName, version: MCP_SERVER_VERSION, tools });
}

export function fallbackOption(model: string): Pick<Options, 'fallbackModel'> {
  const fallback = fallbackFor(model);
  return fallback === undefined ? {} : { fallbackModel: fallback };
}

export function isolatedOptions(query: IsolatedQuery): Options {
  const { model, effort } = query.model;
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

export function failureOf(message: SDKMessage): string | undefined {
  if (message.type !== 'result') return undefined;
  if (message.subtype === 'success' && !message.is_error) return undefined;
  return message.subtype === 'success' ? message.result : `${message.subtype}: ${message.errors.join('; ')}`;
}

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

import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { ToolCall } from './store.js';

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;

export const NOT_EXECUTED_TEXT = '(shadow run: this tool was not executed; the call was recorded)';

/** The same input always gives the same text, whatever order its keys were written in. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function callKey(name: string, input: unknown): string {
  return `${name}:${canonicalJson(input)}`;
}

function textOf(result: CallToolResult): string {
  return result.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

/** Records each call a live turn made, with the result it got, without changing what the tool does. */
export function recordLiveCalls(tools: SdkMcpToolDefinition[], calls: ToolCall[]): SdkMcpToolDefinition[] {
  return tools.map((definition) => ({
    ...definition,
    handler: async (...params: Parameters<SdkMcpToolDefinition['handler']>): Promise<CallToolResult> => {
      const result = await definition.handler(...params);
      calls.push({ name: definition.name, input: params[0], output: textOf(result) });
      return result;
    },
  }));
}

/**
 * The tools a shadow run sees: same names and schemas, but no handler runs. A call the live turn also made, with
 * the same input, is answered with the live result so both models see the same data; any other call gets a fixed
 * "not executed" answer. Every call is appended to `calls`. Nothing a live tool does (Telegram, Workbench, Keg,
 * dispatch) can happen from here, because the live handlers are never referenced.
 */
export function stubTools(tools: SdkMcpToolDefinition[], liveCalls: readonly ToolCall[], calls: ToolCall[]): SdkMcpToolDefinition[] {
  const replay = new Map<string, string>();
  for (const call of liveCalls) {
    if (call.output !== undefined) replay.set(callKey(call.name, call.input), call.output);
  }
  return tools.map((definition) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema,
    handler: async (...params: Parameters<SdkMcpToolDefinition['handler']>): Promise<CallToolResult> => {
      const replayed = replay.get(callKey(definition.name, params[0]));
      calls.push({ name: definition.name, input: params[0], ...(replayed === undefined ? {} : { output: replayed }) });
      return { content: [{ type: 'text', text: replayed ?? NOT_EXECUTED_TEXT }] };
    },
  }));
}

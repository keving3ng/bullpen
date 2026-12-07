import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;

/** A successful MCP tool result carrying `text`. */
export function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

/** A failed MCP tool result: the model sees `error: <text>`. */
export function errorResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text: `error: ${text}` }], isError: true };
}

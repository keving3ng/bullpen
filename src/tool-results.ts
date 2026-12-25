import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';

type CallToolResult = Awaited<ReturnType<SdkMcpToolDefinition['handler']>>;

export function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

export function errorResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text: `error: ${text}` }], isError: true };
}

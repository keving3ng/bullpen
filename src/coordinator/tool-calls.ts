import { TOOL_END_KIND, toolEndPayload } from '../store/tool-end.js';
import type { ParsedEvent, ParsedLine, ToolResult } from './stream.js';

export interface OpenedToolCall {
  id: string;
  name: string;
  launchOnly: boolean;
}

interface OpenCall extends OpenedToolCall {
  startedAtMs: number;
}

export class ToolCalls {
  private readonly open = new Map<string, OpenCall>();

  observe(parsed: ParsedLine, atMs: number): ParsedEvent[] {
    for (const call of parsed.openedCalls) this.open.set(call.id, { ...call, startedAtMs: atMs });
    return parsed.toolResults.flatMap((result) => this.close(result, parsed.backgroundedIds, atMs));
  }

  private close(result: ToolResult, backgroundedIds: readonly string[], atMs: number): ParsedEvent[] {
    const call = this.open.get(result.id);
    if (call === undefined) return [];
    this.open.delete(result.id);
    const movedBashCall = call.name === 'Bash' && backgroundedIds.includes(result.id);
    const payload = toolEndPayload({
      name: call.name,
      toolId: call.id,
      durationMs: Math.max(0, atMs - call.startedAtMs),
      failed: result.isError,
      launchOnly: call.launchOnly || result.launchOnly || movedBashCall,
    });
    return [{ kind: TOOL_END_KIND, payload }];
  }
}

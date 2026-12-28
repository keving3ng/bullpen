import { finishedCall, unfinishedCall } from '../store/tool-calls.js';
import type { StartedToolCall } from '../store/tool-calls.js';
import type { ParsedEvent, ToolResult } from './stream.js';

export class OpenToolCalls {
  private readonly open = new Map<string, { call: StartedToolCall; startedAtMs: number }>();

  started(event: ParsedEvent, atMs: number): void {
    const { callId, name, runId } = event.payload;
    if (typeof callId !== 'string' || typeof name !== 'string' || typeof runId !== 'string') return;
    this.open.set(callId, { call: { callId, name, runId }, startedAtMs: atMs });
  }

  ended(results: readonly ToolResult[], atMs: number): Record<string, unknown>[] {
    return results.flatMap(({ id, isError }) => {
      const found = this.open.get(id);
      this.open.delete(id);
      return found === undefined ? [] : [finishedCall(found.call, atMs - found.startedAtMs, isError)];
    });
  }

  attemptEnded(): Record<string, unknown>[] {
    const unfinished = [...this.open.values()].map(({ call }) => unfinishedCall(call));
    this.open.clear();
    return unfinished;
  }
}

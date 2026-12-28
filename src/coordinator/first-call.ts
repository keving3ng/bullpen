import type { ParsedLine } from './stream.js';

const UNKNOWN = 'unknown';

export interface FirstCallFigures {
  inputTokens: number | undefined;
  cacheWriteTokens: number | undefined;
  cacheReadTokens: number | undefined;
}

export interface RunContext {
  tools: string[] | typeof UNKNOWN;
  inputTokens: number | typeof UNKNOWN;
  cacheWriteTokens: number | typeof UNKNOWN;
  cacheReadTokens: number | typeof UNKNOWN;
}

export class FirstCall {
  private tools: string[] | undefined;
  private recorded = false;

  observe(parsed: ParsedLine): RunContext | undefined {
    this.tools ??= parsed.startTools;
    if (parsed.firstCall !== undefined) return this.record(parsed.firstCall);
    return parsed.result === undefined ? undefined : this.record(undefined);
  }

  close(): RunContext | undefined {
    return this.record(undefined);
  }

  private record(figures: FirstCallFigures | undefined): RunContext | undefined {
    if (this.recorded) return undefined;
    this.recorded = true;
    return {
      tools: this.tools ?? UNKNOWN,
      inputTokens: figures?.inputTokens ?? UNKNOWN,
      cacheWriteTokens: figures?.cacheWriteTokens ?? UNKNOWN,
      cacheReadTokens: figures?.cacheReadTokens ?? UNKNOWN,
    };
  }
}

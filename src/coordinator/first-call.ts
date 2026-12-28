import type { DatabaseSync } from 'node:sqlite';
import type { CallTokens, ParsedLine } from './stream.js';

export const FIRST_CALL_EVENT = 'first_call';

const UNKNOWN_TOKENS: CallTokens = { inputTokens: null, cacheWriteTokens: null, cacheReadTokens: null };

export interface FirstCallRecord extends CallTokens {
  tools: string[] | null;
}

export const UNKNOWN_FIRST_CALL: FirstCallRecord = { tools: null, ...UNKNOWN_TOKENS };

export class FirstCall {
  private tools: string[] | null = null;
  private recorded = false;

  observe(parsed: ParsedLine): FirstCallRecord | undefined {
    if (parsed.startTools !== undefined) this.tools = parsed.startTools;
    return parsed.callTokens === undefined ? undefined : this.record(parsed.callTokens);
  }

  runEnded(): FirstCallRecord | undefined {
    return this.record(UNKNOWN_TOKENS);
  }

  private record(tokens: CallTokens): FirstCallRecord | undefined {
    if (this.recorded) return undefined;
    this.recorded = true;
    return { tools: this.tools, ...tokens };
  }
}

export function hasLostFirstCall(db: DatabaseSync, runId: string): boolean {
  const started = db.prepare('SELECT 1 FROM run_attempts WHERE run_id = ?').get(runId) !== undefined;
  return started && db.prepare("SELECT 1 FROM events WHERE kind = ? AND json_extract(payload, '$.runId') = ?").get(FIRST_CALL_EVENT, runId) === undefined;
}

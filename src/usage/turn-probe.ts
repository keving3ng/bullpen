import type { Options, query } from '@anthropic-ai/claude-agent-sdk';
import { withTimeout } from '../async.js';
import { errorMessage } from '../errors.js';
import { HAIKU } from '../models.js';
import { readingsFromRateLimitInfo } from './readings.js';
import type { WindowReading } from './readings.js';

const TURN_PROMPT = 'Reply with ok.';

export type TurnQueryFn = (params: Parameters<typeof query>[0]) => AsyncIterable<{ type: string; rate_limit_info?: unknown }>;

export interface TurnProbeInput {
  query: TurnQueryFn;
  options: Options;
  timeoutMs: number;
  now: () => Date;
}

export interface TurnProbeResult {
  readings: WindowReading[] | undefined;
  miss: string | undefined;
}

function turnOptions(options: Options): Options {
  return { ...options, model: HAIKU, maxTurns: 1, systemPrompt: TURN_PROMPT, persistSession: false };
}

export async function probeByTurn(input: TurnProbeInput): Promise<TurnProbeResult> {
  const readings: WindowReading[] = [];
  const consume = async (): Promise<void> => {
    for await (const message of input.query({ prompt: TURN_PROMPT, options: turnOptions(input.options) })) {
      if (message.type === 'rate_limit_event') readings.push(...readingsFromRateLimitInfo(message.rate_limit_info, 'probe', input.now().toISOString()));
    }
  };
  let failure: string | undefined;
  try {
    await withTimeout(consume(), input.timeoutMs, 'usage turn');
  } catch (error) {
    failure = errorMessage(error);
  }
  if (readings.length > 0) return { readings, miss: undefined };
  return { readings: undefined, miss: failure ?? 'the usage turn reported no rate limit' };
}

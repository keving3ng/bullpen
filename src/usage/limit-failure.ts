import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

const LIMIT_TEXT = /usage limit reached|hit your (?:[\w-]+ )?limit|API Error: 429/i;
const HTTP_TOO_MANY_REQUESTS = 429;

type FailureCause = 'limit' | 'other' | 'unsaid';

function causeOfResult(message: Extract<SDKMessage, { type: 'result' }>): FailureCause {
  const status = message.subtype === 'success' ? message.api_error_status : undefined;
  if (typeof status === 'number') return status === HTTP_TOO_MANY_REQUESTS ? 'limit' : 'other';
  const text = message.subtype === 'success' ? message.result : JSON.stringify(message);
  return LIMIT_TEXT.test(text) ? 'limit' : 'unsaid';
}

function causeOf(message: SDKMessage): FailureCause {
  if (message.type === 'result') return causeOfResult(message);
  if (message.type !== 'assistant' || message.error === undefined) return 'unsaid';
  return message.error === 'rate_limit' ? 'limit' : 'other';
}

export function failedOnLimit(failures: readonly SDKMessage[], thrown: { error: unknown } | undefined): boolean {
  const causes = failures.map(causeOf);
  if (causes.includes('other')) return false;
  if (causes.includes('limit')) return true;
  return failures.length === 0 && thrown !== undefined && LIMIT_TEXT.test(String(thrown.error));
}

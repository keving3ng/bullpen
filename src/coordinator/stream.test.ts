import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { OutcomeTracker, parseStreamLine } from './stream.js';
import type { ParsedEvent, RunOutcome } from './stream.js';

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../test/fixtures');
const COMMANDS = { testCommand: ['npm', 'run', 'build'], deployCommand: ['npm', 'run', 'homelab:deploy'] };

function replay(name: string, exitCode: number): { events: ParsedEvent[]; outcome: RunOutcome } {
  const lines = readFileSync(join(FIXTURE_DIR, name), 'utf8').split('\n').filter((l) => l.length > 0);
  const tracker = new OutcomeTracker();
  const events: ParsedEvent[] = [];
  for (const line of lines) {
    const parsed = parseStreamLine(line, COMMANDS);
    events.push(...parsed.events, ...tracker.observe(parsed, line));
  }
  return { events, outcome: tracker.outcome(exitCode) };
}

const kinds = (events: ParsedEvent[]): string[] => events.map((e) => e.kind);

test('ok fixture yields ok outcome and commit/push/test/deploy/subagent events', () => {
  const { events, outcome } = replay('stream-ok.jsonl', 0);
  assert.deepEqual(outcome, { kind: 'ok' });
  for (const kind of ['commit', 'push', 'test', 'deploy', 'subagent_start', 'subagent_stop', 'usage']) {
    assert.ok(kinds(events).includes(kind as ParsedEvent['kind']), kind);
  }
  const toolNames = events.filter((e) => e.kind === 'tool_use').map((e) => e.payload['name']);
  assert.deepEqual(toolNames, ['Read', 'Bash', 'Bash', 'Bash', 'Bash']);
});

test('limit fixture yields limit_hit with resetsAt and usage events', () => {
  const { events, outcome } = replay('stream-limit.jsonl', 1);
  assert.deepEqual(outcome, { kind: 'limit_hit', resetsAt: 1796200000 });
  assert.ok(kinds(events).includes('usage'));
});

test('a usage limit reported only as an error yields limit_hit with the last known resetsAt', () => {
  const { outcome } = replay('stream-limit-error.jsonl', 1);
  assert.deepEqual(outcome, { kind: 'limit_hit', resetsAt: 1796300000 });
});

test('a rate limit reported alone, without a rate_limit_event, is limit_hit', () => {
  const lines = {
    'result with api_error_status 429': { type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: 'API Error' },
    'assistant rate_limit error': { type: 'assistant', message: { content: [] }, error: 'rate_limit' },
    'result error rate_limit': { type: 'result', subtype: 'error_during_execution', is_error: true, error: 'rate_limit' },
  };
  for (const [name, message] of Object.entries(lines)) {
    const tracker = new OutcomeTracker();
    const line = JSON.stringify(message);
    tracker.observe(parseStreamLine(line), line);
    assert.deepEqual(tracker.outcome(1), { kind: 'limit_hit', resetsAt: undefined }, name);
  }
});

test('BULLPEN-159: a billing error is billing_exhausted only off the subscription; a subscription run reads it as before', () => {
  const cases: [string, object[], string, string][] = [
    ['assistant billing_error', [{ type: 'assistant', message: { content: [] }, error: 'billing_error' }, { type: 'result', is_error: true, result: 'API Error: 400' }], 'billing_exhausted', 'error'],
    ['result credit text', [{ type: 'result', subtype: 'success', is_error: true, result: 'Credit balance is too low' }], 'billing_exhausted', 'error'],
    ['with a rate limit too', [{ type: 'assistant', message: { content: [] }, error: 'rate_limit' }, { type: 'result', is_error: true, error: 'billing_error', result: 'Credit balance is too low' }], 'billing_exhausted', 'limit_hit'],
  ];
  for (const [name, messages, offSubscription, subscription] of cases) {
    const tracker = new OutcomeTracker();
    for (const message of messages) {
      const line = JSON.stringify(message);
      tracker.observe(parseStreamLine(line), line);
    }
    assert.equal(tracker.outcome(1, true).kind, offSubscription, `${name}, off the subscription`);
    assert.equal(tracker.outcome(1).kind, subscription, `${name}, subscription`);
  }
});

test('BULLPEN-697: a spend limit refusal is its own outcome off the subscription, not a subscription limit hit', () => {
  const workspace = 'You have reached your specified workspace API usage limits.';
  const cases: [string, object[], string][] = [
    ['400 usage limits', [{ type: 'result', is_error: true, result: 'API Error: 400 You have reached your specified API usage limits.' }], 'error'],
    ['400 workspace limits', [{ type: 'result', is_error: true, subtype: 'error_during_execution', errors: [workspace] }], 'error'],
    ['400 bundled CLI wording', [{ type: 'result', is_error: true, result: 'API Error: 400 You have reached your specified monthly usage limits.' }], 'error'],
    ['429 enforced limit', [{ type: 'assistant', message: { content: [{ type: 'text', text: 'API Error: 429 enforced_spend_limit_reached' }] }, error: 'rate_limit' }, { type: 'result', is_error: true, result: 'API Error: 429' }], 'limit_hit'],
  ];
  for (const [name, messages, subscription] of cases) {
    const tracker = new OutcomeTracker();
    for (const message of messages) {
      const line = JSON.stringify(message);
      tracker.observe(parseStreamLine(line), line);
    }
    assert.equal(tracker.outcome(1, true).kind, 'spend_limit', name);
    assert.equal(tracker.outcome(1).kind, subscription, `${name}, subscription`);
  }
});

test('error fixture yields error outcome from the result message', () => {
  const { outcome } = replay('stream-error.jsonl', 0);
  assert.deepEqual(outcome, { kind: 'error', message: 'Reached max turns' });
});

test('non-zero exit without an error result is an error', () => {
  const tracker = new OutcomeTracker();
  assert.deepEqual(tracker.outcome(2), { kind: 'error', message: 'claude exited with code 2' });
});

test('garbage line yields one error event and does not throw', () => {
  const parsed = parseStreamLine('not json {');
  assert.deepEqual(kinds(parsed.events), ['error']);
});

test('rate limit signal carries status, resetsAt, type, utilization', () => {
  const line = readFileSync(join(FIXTURE_DIR, 'stream-ok.jsonl'), 'utf8').split('\n')[1] ?? '';
  const parsed = parseStreamLine(line);
  assert.equal(parsed.rateLimit?.status, 'allowed');
  assert.equal(parsed.rateLimit?.resetsAt, 1796183400);
  assert.equal(parsed.rateLimit?.rateLimitType, 'five_hour');
  assert.equal(parsed.rateLimit?.utilization, 0.21);
});

test('long Bash commands are truncated in payloads', () => {
  const command = 'echo ' + 'x'.repeat(500);
  const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command } }] } });
  const payload = parseStreamLine(line).events[0]?.payload;
  assert.equal(String(payload?.['command']).length, 200);
});

test('without commands, no test or deploy events are emitted', () => {
  const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'npm run build' } }] } });
  assert.deepEqual(kinds(parseStreamLine(line).events), ['tool_use']);
});

test('a result line carries a finite, non-negative total_cost_usd as costUsd; anything else is missing', () => {
  const priced = parseStreamLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 2.5 }));
  assert.deepEqual(priced.result, { isError: false, message: 'ok', costUsd: 2.5, numTurns: undefined });
  const cases: Array<[string, number | undefined]> = [['', undefined], [',"total_cost_usd":"9"', undefined], [',"total_cost_usd":-1', undefined],
    [',"total_cost_usd":-0.01', undefined], [',"total_cost_usd":1e999', undefined], [',"total_cost_usd":0', 0]];
  for (const [cost, expected] of cases) {
    const parsed = parseStreamLine(`{"type":"result","subtype":"success","is_error":false,"result":"ok"${cost}}`);
    assert.equal(parsed.result?.costUsd, expected, cost);
  }
});

test('BULLPEN-222: a result line carries the turns the claude process reported', () => {
  const parsed = parseStreamLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', num_turns: 6 }));
  assert.equal(parsed.result?.numTurns, 6);
});

test('BULLPEN-219: a result line carries its session and the process token totals over every model, as its cost does', () => {
  const line = (extra: object): string => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'sess-9',
    usage: { input_tokens: 5, output_tokens: 900, cache_read_input_tokens: 70000, cache_creation_input_tokens: 3000 }, ...extra });
  const modelUsage = {
    'claude-opus-5-6': { inputTokens: 5, outputTokens: 900, cacheReadInputTokens: 70000, cacheCreationInputTokens: 3000 },
    'claude-haiku-5-5': { inputTokens: 40, outputTokens: 100, cacheReadInputTokens: 0, cacheCreationInputTokens: 500 },
  };
  assert.equal(parseStreamLine(line({ modelUsage })).sessionId, 'sess-9');
  assert.deepEqual(parseStreamLine(line({ modelUsage })).result?.tokens, {
    models: ['claude-opus-5-6', 'claude-haiku-5-5'], inputTokens: 45, outputTokens: 1000, cacheReadTokens: 70000, cacheWriteTokens: 3500,
    byModel: {
      'claude-opus-5-6': { inputTokens: 5, outputTokens: 900, cacheReadTokens: 70000, cacheWriteTokens: 3000 },
      'claude-haiku-5-5': { inputTokens: 40, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 500 },
    },
  });
  assert.deepEqual(parseStreamLine(line({})).result?.tokens, { models: [], inputTokens: 5, outputTokens: 900, cacheReadTokens: 70000, cacheWriteTokens: 3000, byModel: {} }, 'no modelUsage: the top-level usage');
});

test('BULLPEN-351: a bare 429 after a weekly warning waits for the five-hour reset; an explicit rejection waits for its own window', () => {
  const weekly = { rateLimitType: 'seven_day', resetsAt: 1796900000 };
  const event = (info: object): object => ({ type: 'rate_limit_event', rate_limit_info: info });
  const bare = { type: 'assistant', message: { content: [] }, error: 'rate_limit' };
  const fiveHour = event({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1796300000 });
  const warning = event({ status: 'allowed_warning', ...weekly });
  const cases: [string, object[], number | undefined][] = [
    ['warning after the five-hour reading', [fiveHour, warning, bare], 1796300000],
    ['five-hour reset only inside the warning', [event({ status: 'allowed_warning', ...weekly, unifiedWindows: { five_hour: { resetsAt: 1796300000 } } }), bare], 1796300000],
    ['five-hour reset unknown', [warning, bare], undefined],
    ['weekly rejection', [fiveHour, event({ status: 'rejected', ...weekly }), bare], 1796900000],
    ['weekly rejection inside a five-hour event', [event({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1796300000, unifiedWindows: { seven_day: { status: 'rejected', resetsAt: 1796900000 } } }), bare], 1796900000],
  ];
  for (const [name, messages, resetsAt] of cases) {
    const tracker = new OutcomeTracker();
    for (const message of messages) {
      const line = JSON.stringify(message);
      tracker.observe(parseStreamLine(line), line);
    }
    assert.deepEqual(tracker.outcome(1), { kind: 'limit_hit', resetsAt }, name);
  }
});

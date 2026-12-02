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

test('a result with api_error_status 429 alone is limit_hit', () => {
  const tracker = new OutcomeTracker();
  const line = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: 'API Error' });
  tracker.observe(parseStreamLine(line), line);
  assert.deepEqual(tracker.outcome(1), { kind: 'limit_hit', resetsAt: undefined });
});

test('an assistant rate_limit error alone is limit_hit', () => {
  const tracker = new OutcomeTracker();
  const line = JSON.stringify({ type: 'assistant', message: { content: [] }, error: 'rate_limit' });
  tracker.observe(parseStreamLine(line), line);
  assert.deepEqual(tracker.outcome(1), { kind: 'limit_hit', resetsAt: undefined });
});

test('a result error of rate_limit is limit_hit', () => {
  const tracker = new OutcomeTracker();
  const line = JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, error: 'rate_limit' });
  tracker.observe(parseStreamLine(line), line);
  assert.deepEqual(tracker.outcome(1), { kind: 'limit_hit', resetsAt: undefined });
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

test('a result line carries its total_cost_usd as costUsd (undefined when absent)', () => {
  const priced = parseStreamLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 2.5 }));
  assert.deepEqual(priced.result, { isError: false, message: 'ok', costUsd: 2.5 });
  const unpriced = parseStreamLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }));
  assert.equal(unpriced.result?.costUsd, undefined);
  const bogus = parseStreamLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: '9' }));
  assert.equal(bogus.result?.costUsd, undefined);
});

test('a negative or non-finite total_cost_usd is treated as missing', () => {
  for (const cost of [-1, -0.01]) {
    const parsed = parseStreamLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: cost }));
    assert.equal(parsed.result?.costUsd, undefined, String(cost));
  }
  // JSON has no Infinity/NaN literal: an overflowing number parses to Infinity.
  const huge = parseStreamLine('{"type":"result","subtype":"success","is_error":false,"result":"ok","total_cost_usd":1e999}');
  assert.equal(huge.result?.costUsd, undefined);
  const zero = parseStreamLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0 }));
  assert.equal(zero.result?.costUsd, 0);
});

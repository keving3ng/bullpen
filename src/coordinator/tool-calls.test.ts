import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OutcomeTracker, parseStreamLine } from './stream.js';
import type { ParsedEvent } from './stream.js';

const STARTED_AT_MS = 1_000;
const ENDED_AT_MS = 4_500;
const TOOK_MS = ENDED_AT_MS - STARTED_AT_MS;

interface Call {
  name: string;
  input?: Record<string, unknown>;
  content?: string;
  isError?: boolean;
  toolUseResult?: Record<string, unknown>;
}

function record(tracker: OutcomeTracker, message: object, atMs: number): ParsedEvent[] {
  const parsed = parseStreamLine(JSON.stringify(message));
  return [...parsed.events, ...tracker.observe(parsed, atMs)];
}

function opening(call: Call): object {
  return { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: call.name, input: call.input ?? {} }] } };
}

function closing(call: Call): object {
  const block = { type: 'tool_result', tool_use_id: 'toolu_1', content: call.content ?? 'ok', is_error: call.isError === true };
  return { type: 'user', message: { content: [block] }, ...(call.toolUseResult === undefined ? {} : { tool_use_result: call.toolUseResult }) };
}

test('BULLPEN-684: a finished tool call records its duration and failed flag, matched to its start by id, and marks a launch', () => {
  const launched = { launchOnly: true };
  const cases: Array<[string, Call, Record<string, unknown>]> = [
    ['a command', { name: 'Bash', input: { command: 'ls' } }, { failed: false }],
    ['a failed command', { name: 'Bash', input: { command: 'false' }, isError: true }, { failed: true }],
    ['a read of text that mentions the background', { name: 'Read', content: 'it is running in the background' }, { failed: false }],
    ['a background command', { name: 'Bash', input: { command: 'npm start', run_in_background: true } }, { failed: false, ...launched }],
    ['a command moved to the background', { name: 'Bash', input: { command: 'npm test' }, content: 'Command was moved to the background' }, { failed: false, ...launched }],
    ['a foreground command whose output mentions the background', { name: 'Bash', input: { command: 'cat log' }, content: 'it is running in the background', toolUseResult: { stdout: 'it is running in the background' } }, { failed: false }],
    ['a monitor', { name: 'Monitor', input: { command: 'tail -f log' } }, { failed: false, ...launched }],
    ['a subagent waited for', { name: 'Agent' }, { failed: false }],
    ['a subagent launched apart', { name: 'Agent', toolUseResult: { isAsync: true, status: 'async_launched' } }, { failed: false, ...launched }],
  ];
  for (const [name, call, expected] of cases) {
    const tracker = new OutcomeTracker();
    const [started] = record(tracker, opening(call), STARTED_AT_MS);
    const ended = record(tracker, closing(call), ENDED_AT_MS).filter((event) => event.kind === 'tool_end');
    assert.equal(started?.payload['toolId'], 'toolu_1', name);
    assert.deepEqual(ended.map((event) => event.payload), [{ name: call.name, toolId: 'toolu_1', durationMs: TOOK_MS, ...expected }], name);
  }
});

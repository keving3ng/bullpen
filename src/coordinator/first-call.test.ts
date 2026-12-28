import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FirstCall } from './first-call.js';
import type { RunContext } from './first-call.js';
import { parseStreamLine } from './stream.js';

const INIT = { type: 'system', subtype: 'init', tools: ['Bash', 'Artifact'] };
const RESULT = { type: 'result', subtype: 'success', is_error: false, result: 'ok' };
const USAGE = { input_tokens: 7, cache_creation_input_tokens: 40_000, cache_read_input_tokens: 0 };
const call = (usage: object | undefined, parent: string | null = null): object => ({ type: 'assistant', parent_tool_use_id: parent, message: { id: 'm', model: 'claude-opus-5-6', usage, content: [] } });
const UNKNOWN_FIGURES = { inputTokens: 'unknown', cacheWriteTokens: 'unknown', cacheReadTokens: 'unknown' } as const;

function recorded(lines: object[]): RunContext[] {
  const firstCall = new FirstCall();
  const seen = lines.flatMap((line) => firstCall.observe(parseStreamLine(JSON.stringify(line))) ?? []);
  return [...seen, ...[firstCall.close() ?? []].flat()];
}

test('BULLPEN-701: a run records its start tools and first-call tokens once, with missing figures unknown rather than zero', () => {
  const tools = ['Bash', 'Artifact'];
  const cases: [string, object[], RunContext][] = [
    ['the first main call counts, not a subagent or a later one', [INIT, call({ input_tokens: 1 }, 'toolu_1'), call(USAGE), call({ input_tokens: 99 }), RESULT], { tools, inputTokens: 7, cacheWriteTokens: 40_000, cacheReadTokens: 0 }],
    ['a figure the line lacks', [INIT, call({ input_tokens: 7 }), RESULT], { tools, ...UNKNOWN_FIGURES, inputTokens: 7 }],
    ['no call before the result', [INIT, RESULT], { tools, ...UNKNOWN_FIGURES }],
    ['a failed call is not the first call', [INIT, { ...call({ input_tokens: 0 }), error: 'rate_limit' }, { type: 'assistant', message: { model: '<synthetic>', usage: { input_tokens: 0 }, content: [] } }, { ...RESULT, is_error: true }, call(USAGE)], { tools, inputTokens: 7, cacheWriteTokens: 40_000, cacheReadTokens: 0 }],
    ['no start line and a run that ends without a result', [call(undefined)], { tools: 'unknown', ...UNKNOWN_FIGURES }],
  ];
  for (const [name, lines, expected] of cases) assert.deepEqual(recorded(lines), [expected], name);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutForPhone, PHONE_BUBBLE_LIMIT, PHONE_LINE_LIMIT, phoneBubbles, phoneFormatProblems } from './phone-format.js';

const HEAVY_REPLY = [
  'No dispatch this time: vivisualizer deploys fail on a host permission problem that Kevin has to fix, so any new run would hit the same error.',
  '',
  '- **What broke:** VIVI-74 (the docs for removing admin unlock) is merged on main at 785a33d but never shipped. The deploy fails because /data on the Bullpen host can only be passed through, not read (mode 0711), and the deploy tool needs to read every directory on the path. The live service isn\'t affected.',
  '- **Holding:** All 9 Ready vivisualizer tickets wait until the deploy works. Usage isn\'t the problem; it\'s at 33% of the 5-hour window.',
].join('\n');

test('the heavy reply has problems before layout and none after', () => {
  assert.ok(phoneFormatProblems(HEAVY_REPLY).length > 0);
  const laid = layoutForPhone(HEAVY_REPLY);
  assert.deepEqual(phoneFormatProblems(laid), []);
  assert.match(laid, /^- What broke: VIVI-74 \(the docs for removing admin unlock\) is merged on main at 785a33d but never shipped\.$/m);
  assert.match(laid, /^- The live service isn't affected\.$/m);
});

test('layout is idempotent and leaves code blocks alone', () => {
  const text = `Run this:\n\n\`\`\`\n**not bold** ${'y'.repeat(PHONE_LINE_LIMIT + 10)}\n\`\`\``;
  const once = layoutForPhone(text);
  assert.equal(layoutForPhone(once), once);
  assert.match(once, /\*\*not bold\*\*/);
  assert.deepEqual(phoneFormatProblems(once), []);
});

test('identifiers, inline code and abbreviations survive layout', () => {
  const text = `- Leon calls mcp__bullpen__dispatch and \`a**b**c\` on **vivisualizer**, e.g. ${'the run that blocked on the deploy, '.repeat(4)}then stops.`;
  const laid = layoutForPhone(text);
  assert.match(laid, /mcp__bullpen__dispatch/);
  assert.match(laid, /`a\*\*b\*\*c`/);
  assert.match(laid, / on vivisualizer, e\.g\. /);
  assert.deepEqual(phoneFormatProblems(laid), []);
});

test('BULLPEN-409: phoneFormatProblems reports repeated blank lines only outside fenced code', () => {
  const text = 'Run this:\n\n```\nfirst\n\n\nsecond\n```';
  assert.deepEqual(phoneFormatProblems(text), []);
  assert.deepEqual(phoneFormatProblems(`${text}\n\n\nDone.`), ['more than one blank line in a row']);
});

test('bubbles split at blank lines and stay within the limit when sections allow', () => {
  const section = 'a'.repeat(500);
  const bubbles = phoneBubbles([section, section, section].join('\n\n'));
  assert.equal(bubbles.length, 2);
  assert.ok(bubbles.every((bubble) => bubble.length <= PHONE_BUBBLE_LIMIT));
  assert.equal(bubbles.join('\n\n'), [section, section, section].join('\n\n'));
});

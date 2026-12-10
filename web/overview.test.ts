import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderOverview } from './panels/overview.js';
import { allElements, asFake, installFakeDocument } from './testing/fake-dom.js';

installFakeDocument();

const HOSTILE = '<img src=x onerror=alert(1)>';
const INDEX_HTML = fileURLToPath(new URL('../../web/index.html', import.meta.url));
const DATA = {
  now: [{ project: 'kgeng.dev', line: 'making the bakery camera go straight to what you click', since: 'started 12 min ago' }],
  done: [{ project: 'kgeng.dev', text: `The camera now goes straight to what you click. ${HOSTILE}`, link: 'https://kgeng.dev/', when: '1:30 PM' }],
  waiting: [{ project: 'overpour', line: 'Adding a dark mode', note: 'Kevin must approve it' }],
  stuck: [{ project: 'vivi', line: 'Fixing the footer', note: 'the tests fail on the footer' }],
  pacer: 'Paused until 6:10 PM (Toronto time): 5-hour limit.',
};

test('BULLPEN-125: the front page shows each plain section, the write-up and its link as text, and the pacer line', () => {
  const root = asFake(renderOverview(DATA));
  for (const words of ["What's happening now", 'Done today', 'Waiting on you', 'Stuck', 'kgeng.dev: making the bakery camera', 'started 12 min ago', 'Live: https://kgeng.dev/', '1:30 PM', 'the tests fail on the footer', 'Paused until 6:10 PM']) {
    assert.ok(root.textContent.includes(words), words);
  }
  assert.ok(root.textContent.includes(HOSTILE), 'hostile write-up text is shown literally');
  assert.equal(allElements(root).some((element) => ['IMG', 'A', 'SCRIPT'].includes(element.tagName)), false);
});

test('BULLPEN-125: with no data every section says so in plain words', () => {
  const text = asFake(renderOverview({ now: [], done: [], waiting: [], stuck: [], pacer: '' })).textContent;
  for (const words of ['Nothing is running right now.', 'Nothing finished today yet.', 'Nothing needs you.', 'Nothing is stuck.']) assert.ok(text.includes(words), words);
});

test('BULLPEN-125: the agent-facing panels sit behind the details switch, which starts off', () => {
  const page = readFileSync(INDEX_HTML, 'utf8');
  for (const id of ['recent-panel', 'tabs-area', 'detail']) assert.match(page, new RegExp(`id="${id}"[^>]*class="[^"]*agent-only|class="[^"]*agent-only[^"]*"[^>]*id="${id}"`), id);
  assert.match(page, /id="details-switch"/);
  assert.doesNotMatch(page, /<body[^>]*details-on/);
});

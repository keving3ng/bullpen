import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { getJson } from './api-client.js';
import { renderOverview } from './panels/overview.js';
import { renderScoreboard } from './panels/scoreboard.js';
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

test('BULLPEN-96: the scoreboard shows the four numbers per week, unknown where the record is missing, a dash for an empty week', () => {
  const measure = (value: number | string) => ({ value, known: 1 });
  const text = asFake(renderScoreboard({
    weeks: [
      { from: '2026-12-08', to: '2026-12-14', shipped: 3, idea_to_live_hours: measure(30.25), waiting_on_kevin_hours_per_change: measure(72), reworked_share: measure(1 / 3), claude_cost_usd_per_change: measure(2.5) },
      { from: '2026-12-01', to: '2026-12-07', shipped: 2, idea_to_live_hours: measure('unknown'), waiting_on_kevin_hours_per_change: measure('unknown'), reworked_share: measure('unknown'), claude_cost_usd_per_change: measure('unknown') },
      { from: '2026-11-24', to: '2026-11-30', shipped: 0, idea_to_live_hours: measure('unknown'), waiting_on_kevin_hours_per_change: measure('unknown'), reworked_share: measure('unknown'), claude_cost_usd_per_change: measure('unknown') },
    ],
  })).textContent;
  for (const words of ['Idea to live', 'Waiting on Kevin', 'Needed rework', 'Claude per change', 'Dec 8 – Dec 14', '30.3 h', '3 d', '33%', '$2.50', 'Nov 24 – Nov 30']) assert.ok(text.includes(words), words);
  assert.equal(text.split('unknown').length - 1, 4, 'the week with no records says unknown four times; the empty week does not');
  assert.ok(asFake(renderScoreboard({ weeks: [] })).textContent.includes('Nothing shipped yet.'));
});

test('BULLPEN-292: every scoreboard value carries its column name, which a phone shows beside it', () => {
  const root = asFake(renderScoreboard({ weeks: [{ from: '2026-12-08', to: '2026-12-14', shipped: 3 }] }));
  const labels = allElements(root).filter((element) => element.tagName === 'TD').map((cell) => cell.attributes.get('data-label'));
  assert.deepEqual(labels, ['Week', 'Shipped', 'Idea to live', 'Waiting on Kevin', 'Needed rework', 'Claude per change']);
});

test('BULLPEN-158 (review): a read the server never answers fails, so the page is shown without it', async (t) => {
  const limits: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => { limits.push(ms); return AbortSignal.abort(new Error('timed out')); });
  const hung = new Promise(() => undefined);
  t.mock.method(globalThis, 'fetch', async (_path: string, init?: RequestInit) => init?.signal?.throwIfAborted() ?? hung);
  await assert.rejects(Promise.race([getJson('/api/history'), new Promise((resolve) => setImmediate(resolve))]), /timed out/);
  assert.deepEqual(limits, [10_000]);
});

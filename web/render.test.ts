import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebEvent } from './events.js';
import { renderChatMessage } from './panels/chat.js';
import { renderCoordinatorDetail } from './panels/coordinator-detail.js';
import { renderCoordinators, toCoordinatorRuns } from './panels/coordinators.js';
import { renderDirectives, UNTRUSTED_LABEL } from './panels/directives.js';
import { renderHolds } from './panels/holds.js';
import { renderJobs } from './panels/jobs.js';
import { renderQueue } from './panels/queue.js';
import { renderEventRow } from './panels/recent-events.js';
import { renderServices } from './panels/services.js';
import { renderTraces } from './panels/traces.js';
import { renderUsage } from './panels/usage.js';
import { allElements, asFake, installFakeDocument } from './testing/fake-dom.js';
import type { FakeElement } from './testing/fake-dom.js';

const HOSTILE = '<img src=x onerror=alert(1)>';
const TS = '2026-12-03T19:00:00.000Z';
const MARKUP_TAGS = ['IMG', 'SCRIPT', 'IFRAME', 'OBJECT', 'EMBED', 'STYLE', 'A'];

installFakeDocument();

function event(overrides: Partial<WebEvent>): WebEvent {
  return { id: 1, ts: TS, actor: 'leon', kind: 'message', project: 'vivi', ticket: 'VIVI-1', payload: {}, ...overrides };
}

function assertShownAsText(root: unknown, label: string): FakeElement {
  const node = asFake(root);
  assert.ok(node.textContent.includes(HOSTILE), `${label}: hostile text not shown literally`);
  const tags = allElements(node).map((element) => element.tagName);
  for (const tag of MARKUP_TAGS) assert.equal(tags.includes(tag), false, `${label}: created <${tag}>`);
  return node;
}

test('ui escapes untrusted text in chat, events and the coordinator detail', () => {
  assertShownAsText(renderChatMessage(event({ payload: { text: HOSTILE } })), 'chat');
  assertShownAsText(renderEventRow(event({ kind: 'stuck', actor: HOSTILE, payload: { reason: HOSTILE } })), 'event row');
  const runs = toCoordinatorRuns({ active: [{ runId: 'r1', project: 'vivi', ticket: HOSTILE, directiveId: 3, status: 'running', startedAt: TS }], ended: [] });
  const run = runs.active[0];
  assert.ok(run !== undefined);
  assertShownAsText(renderCoordinatorDetail(run, [event({ ticket: HOSTILE, payload: { message: HOSTILE } })]), 'detail');
});

test('ui escapes untrusted text in every tab', () => {
  const rendered: Array<[string, unknown]> = [
    ['coordinators', renderCoordinators({ active: [], ended: [{ runId: 'r', project: 'p', ticket: 'T-1', directive: 0, status: 'blocked', outcome: 'x', startedAt: TS, endedAt: TS, reason: HOSTILE }] }, () => undefined)],
    ['queue', renderQueue({ at: TS, ready: [{ project: 'p', ticket: 'T-2', title: HOSTILE, priority: 1, verdict: 'ok' }], stuck: [], endedBad: [] })],
    ['directives', renderDirectives([{ id: 4, kind: 'standing', text: HOSTILE, createdAt: TS, active: false, urgent: false, untrusted: true }])],
    ['jobs', renderJobs([{ id: 1, name: 'n', kind: 'prompt', schedule: '0 9 * * *', delivery: 'telegram', active: true, approved: true, prompt: HOSTILE }])],
    ['usage', renderUsage({ band: 'daytime', windows: [], pausedUntil: 1_800_000_000, pauseReason: HOSTILE })],
    ['services', renderServices({ at: TS, services: [{ service: HOSTILE, status: 'unhealthy', consecutiveFailures: 3 }] })],
    ['holds', renderHolds([{ ticket: 'T-3', reason: HOSTILE, setBy: 'kevin', setAt: TS }])],
  ];
  for (const [label, root] of rendered) assertShownAsText(root, label);
});

test('BULLPEN-171: the usage tab shows the API credit spend over its window', () => {
  const apiCredit = { window: { key: '2026-12', from: '2026-12-18', to: '2027-01-17' }, spentUsd: 12.5, capUsd: 100 };
  const node = asFake(renderUsage({ band: 'daytime', windows: [], apiCredit }));
  assert.ok(node.textContent.includes('API credit: $12.50 of $100.00, 2026-12-18 to 2027-01-17'), node.textContent);
  const live = asFake(renderUsage({ band: 'daytime', windows: [], liveSettings: 'Sprint mode is on (set by kevin 2026-12-24 1:00 PM).' })).textContent;
  for (const shown of ['Sprint mode is on (set by kevin', 'from Telegram with /sprint, /runlimit']) assert.ok(live.includes(shown), live);
  const claudeUsage = [{ ticket: 'unattributed', sessions: 3, inputTokens: 1200, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 1.5, unmeasuredRows: 2 }];
  const usage = asFake(renderUsage({ band: 'daytime', windows: [], claudeUsage })).textContent;
  for (const shown of ['Unattributed', '1.2K', '~$1.50', 'Cost (est.)']) assert.ok(usage.includes(shown), shown);
  assert.ok(usage.includes('2 usage rows are missing some counts (a row is one ticket session, or one turn of Unattributed work)'), usage);
  assert.ok(usage.includes('usage_unknown'), usage);
  assert.ok(!usage.includes('sessions stopped'), usage);
  const one = asFake(renderUsage({ band: 'daytime', windows: [], claudeUsage: [{ ...claudeUsage[0], unmeasuredRows: 1 }] })).textContent;
  assert.ok(one.includes('1 usage row is missing some counts'), one);
});

test('BULLPEN-597: the usage tab shows ChatGPT limits and ended weeks apart from Claude', () => {
  const limits = { fiveHour: { usedPercent: 12, resetsAt: TS }, week: { usedPercent: 37, resetsAt: TS }, readAt: TS, stale: false, fiveHourReset: false, weekReset: false };
  const week = { resetAt: TS, readAt: TS, lastUsedPercent: 72, usedPercent: 72, unusedPoints: 28, heldBackPoints: 10 };
  const shown = (chatgpt: object): string => asFake(renderUsage({ band: 'daytime', windows: [], chatgpt })).textContent;
  const cases: [string, object, string[], string[]][] = [
    ['fresh', { limits, weeks: [week] }, ['ChatGPT limits, separate from Claude', '12%', '37%', new Date(TS).toLocaleString(), '72%', '28 points', 'the 10 always held back'], ['This is old', 'Not measured%']],
    ['old', { limits: { ...limits, stale: true, fiveHourReset: true }, weeks: [] }, ['Reset since the last reading', '37%', 'This is old', 'No ChatGPT week has ended yet.'], ['12%']],
    ['unmeasured', { limits: null, weeks: [{ ...week, usedPercent: null, unusedPoints: null }] }, ['No ChatGPT readings yet.', 'Not measured'], ['0 points', '72%']],
  ];
  for (const [name, chatgpt, present, absent] of cases) {
    const text = shown(chatgpt);
    for (const part of present) assert.ok(text.includes(part), `${name}: ${part} in ${text}`);
    for (const part of absent) assert.ok(!text.includes(part), `${name}: no ${part} in ${text}`);
  }
});

test('untrusted directives are marked visibly; trusted ones are not', () => {
  const marked = asFake(renderDirectives([{ id: 4, kind: 'standing', text: 'proposal', createdAt: TS, active: false, urgent: false, untrusted: true }]));
  assert.ok(marked.textContent.includes(UNTRUSTED_LABEL));
  assert.ok(allElements(marked).some((element) => element.className === 'untrusted'));
  const plain = asFake(renderDirectives([{ id: 1, kind: 'direct', text: 'do it', createdAt: TS, active: true, urgent: false, untrusted: false }]));
  assert.equal(plain.textContent.includes(UNTRUSTED_LABEL), false);
});

test('an unapproved job prompt is shown as withheld', () => {
  const node = asFake(renderJobs([{ id: 2, name: 'n', kind: 'prompt', schedule: 's', delivery: 'telegram', active: true, approved: false }]));
  assert.ok(node.textContent.includes('withheld'));
});

test('BULLPEN-562: a release trace groups waiting and computing bars and says whether to profile', () => {
  const step = (label: string, kind: string, startMs: number, endMs: number) => ({ label, kind, startMs, endMs });
  const release = {
    startMs: 0, endMs: 600_000, changes: 2, totals: { waiting: 450_000, computing: 150_000, unmeasured: 0 }, largest: 'Waiting for agents', profile: 'no', evidence: HOSTILE,
    steps: [step('Waiting for agents', 'waiting', 150_000, 600_000), step('Running tests', 'computing', 0, 150_000)],
  };
  const loop = { windowMs: 3_600_000, busyMs: 60_000, cpuMs: 900, profile: 'no', evidence: '', steps: [{ label: 'Reading tickets', runs: 4, totalMs: 60_000, medianMs: 15_000, longestMs: 20_000, cpuMs: 900 }, { label: 'Tiny step', runs: 4, totalMs: 4, medianMs: 1, longestMs: 1, cpuMs: 1 }] };
  const root = assertShownAsText(renderTraces({ releases: [release], loop }), 'traces');
  for (const text of ['2 tickets in 10 min', 'Waiting 8 min', 'Computing 3 min', 'not worth taking', 'Between passes 59 min', '900 ms', '1 more step took under 1% each.']) assert.ok(root.textContent.includes(text), `${text} in ${root.textContent}`);
  const bars = allElements(root).filter((element) => element.className.startsWith('trace-bar')).map((element) => [element.className, element.style.left, element.style.width]);
  assert.deepEqual(bars, [['trace-bar trace--waiting', '25%', '75%'], ['trace-bar trace--computing', '0%', '25%']]);
  assert.ok(asFake(renderTraces({ releases: [], loop: null })).textContent.includes('No release has gone live yet.'));
});

test('BULLPEN-684: a tool call row shows its tool and command without the call and run ids', () => {
  const row = asFake(renderEventRow(event({ kind: 'tool_use', payload: { name: 'Bash', callId: 'toolu_1', command: 'npm test', runId: 'run-1' } })));
  const text = allElements(row).map((element) => element.textContent).join(' ');
  assert.match(text, /npm test/);
  assert.doesNotMatch(text, /toolu_1|run-1/);
});

test('BULLPEN-725: the running and ended tables show the server of each run', () => {
  const run = { project: 'p', status: 'x', startedAt: TS };
  const root = asFake(renderCoordinators({
    active: [{ ...run, runId: 'r1', ticket: 'P-1', directiveId: 0, server: 'beckwith' }],
    ended: [{ ...run, runId: 'r2', ticket: 'P-2', directive: 0, outcome: 'done', endedAt: TS, server: 'jonas' }, { ...run, runId: 'r3', ticket: 'P-3', directive: 0, outcome: 'done', endedAt: TS, server: 'unknown' }],
  }, () => undefined));
  const cells = allElements(root).filter((element) => ['TH', 'TD'].includes(element.tagName)).map((element) => element.textContent);
  assert.equal(cells.filter((text) => text === 'Server').length, 2);
  for (const server of ['beckwith', 'jonas', 'unknown']) assert.ok(cells.includes(server), server);
});

test('clicking a coordinator ticket selects that run', () => {
  const selected: string[] = [];
  const root = asFake(renderCoordinators({ active: [{ runId: 'r9', project: 'p', ticket: 'P-9', directiveId: 0, status: 'running', startedAt: TS }], ended: [] }, (run) => selected.push(run.runId)));
  const button = allElements(root).find((element) => element.tagName === 'BUTTON');
  assert.ok(button !== undefined);
  button.click();
  assert.deepEqual(selected, ['r9']);
});

test('chat bubbles are styled by speaker', () => {
  assert.equal(asFake(renderChatMessage(event({ actor: 'kevin', payload: { text: 'hi' } }))).className, 'chat-msg chat-msg--kevin');
  assert.equal(asFake(renderChatMessage(event({ actor: 'leon', payload: { text: 'hello' } }))).className, 'chat-msg chat-msg--leon');
});

test('an event row class comes from a closed list of kinds, never the raw kind', () => {
  assert.equal(asFake(renderEventRow(event({ kind: 'stuck' }))).className, 'event event--stuck');
  assert.equal(asFake(renderEventRow(event({ kind: 'tool_use' }))).className, 'event event--other');
  assert.equal(asFake(renderEventRow(event({ kind: 'x" onclick="y' }))).className, 'event event--other');
});

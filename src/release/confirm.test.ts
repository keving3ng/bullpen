import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbenchClient } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { confirmTickets } from './confirm.js';
import type { ConfirmDeps, Judgement } from './confirm.js';
import type { ReleaseRow } from './store.js';
import { waitsOnRelease } from './close.js';
import type { Verdict } from './judge.js';

const TASK = {
  project_id: 'bullpen', title: 'Show the total', description: '', acceptance: '', work_type: 'planned', labels: [], held_for_human: [], status: 'blocked', version: 3,
  created_by: 'human', created_by_authenticated: true, text_edited_by: 'human', text_edited_by_authenticated: true, events: [],
  blocker: { cause: 'dependency', reason: '', resolution: { owner: 'agent', action: 'ships with next self-deploy' } },
};

const DELIVERED: Verdict = { kind: 'delivered', commits: ['a'] };

function updated(actor: string, field: string): { id: number; kind: string; actor: string; created_at: number; fields: string[] } {
  return { id: 1, kind: 'updated', actor, created_at: 1700000000, fields: [field] };
}

function setup(tasks: Record<string, Record<string, unknown>>, judge: ConfirmDeps['judge'], now = () => new Date()) {
  const db = openDatabase(':memory:');
  const workbench = createWorkbenchClient({
    baseUrl: 'https://workbench.test', agent: 'bullpen-release',
    fetch: async (url) => {
      const id = String(url).split('/').at(-1) ?? '';
      return new Response(JSON.stringify({ ...TASK, id, ...tasks[id] }), { headers: { 'content-type': 'application/json' } });
    },
  });
  const deps: ConfirmDeps = { db, now, judge, waits: waitsOnRelease, workbench, isTrusted: async () => true, mainBundle: async () => ({ dir: '/seed', bundlePath: '/seed/main.bundle', commit: 'a' }), removeBundle: () => undefined, warn: () => undefined };
  const judgement = (): Promise<Judgement> => confirmTickets(deps, { head: 'a', commits: [], closable: Object.keys(tasks) } as unknown as ReleaseRow);
  const confirm = async (): Promise<string[]> => Object.keys((await judgement()).confirmed);
  return { db, deps, judgement, confirm };
}

test('BULLPEN-583: a rewritten or retyped ticket, or one Kevin named in a message, is never judged', async () => {
  const tasks = {
    'BULLPEN-1': {},
    'BULLPEN-2': { text_edited_by: 'bullpen-coord', text_edited_by_authenticated: false },
    'BULLPEN-3': { text_edited_by_authenticated: false },
    'BULLPEN-4': { events: [updated('bullpen-coord', 'work_type')] },
    'BULLPEN-5': { events: undefined },
    'BULLPEN-6': {},
    'BULLPEN-7': { events: [updated('human', 'work_type')] },
    'BULLPEN-8': { labels: ['human-only'] },
    'BULLPEN-9': { labels: ['design-choice'] },
    'BULLPEN-95': {},
    'BULLPEN-60': { events: [updated('bullpen-coord', 'status')] },
    'BULLPEN-96': {},
  };
  const run = setup(tasks, async () => DELIVERED);
  appendEvent(run.db, new Redactor(), { actor: 'kevin', kind: 'message', payload: { text: 'No, bullpen-6 is not what I asked for.' } });
  appendEvent(run.db, new Redactor(), { actor: 'kevin', kind: 'message', payload: { text: 'Hold BULLPEN-94/95 for me.' } });
  appendEvent(run.db, new Redactor(), { actor: 'kevin', kind: 'message', payload: { text: 'Leave bullpen 93 and 96 open.' } });
  assert.deepEqual(await run.confirm(), ['BULLPEN-1', 'BULLPEN-60']);
});

function waitingTickets(count: number): Record<string, Record<string, unknown>> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`BULLPEN-${index + 1}`, {}]));
}

test('BULLPEN-583: judging stops at one limit for the whole release, even when calls never return, and BULLPEN-729: names the tickets it did not reach', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const judged: string[] = [];
  let started = (): void => undefined;
  const reached = new Promise<void>((resolve) => { started = resolve; });
  const run = setup(waitingTickets(7), async ({ ticket }) => {
    judged.push(ticket);
    if (ticket === 'BULLPEN-1') return DELIVERED;
    if (ticket === 'BULLPEN-2') return { kind: 'unjudged', why: 'unread' };
    if (judged.length === 6) started();
    return new Promise<never>(() => undefined);
  });
  const judgement = run.judgement();
  await reached;
  t.mock.timers.tick(5 * 60_000);
  const { confirmed, notReached } = await judgement;
  assert.deepEqual(Object.keys(confirmed), ['BULLPEN-1']);
  assert.deepEqual(notReached, ['BULLPEN-3', 'BULLPEN-4', 'BULLPEN-5', 'BULLPEN-6', 'BULLPEN-7'], 'BULLPEN-2 was judged and not confirmed, so it is not listed');
  assert.deepEqual(judged, ['BULLPEN-1', 'BULLPEN-2', 'BULLPEN-3', 'BULLPEN-4', 'BULLPEN-5', 'BULLPEN-6'], 'nothing starts after the limit');
});

test('BULLPEN-729: a main that cannot be read leaves every eligible ticket not reached', async () => {
  const run = setup(waitingTickets(2), async () => DELIVERED);
  run.deps.mainBundle = async () => { throw new Error('git fetch failed'); };
  assert.deepEqual(await run.judgement(), { confirmed: {}, notReached: ['BULLPEN-1', 'BULLPEN-2'], shortfalls: {} });
});

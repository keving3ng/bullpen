import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkbenchClient } from '../clients/workbench.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { confirmTickets } from './confirm.js';
import type { ConfirmDeps } from './confirm.js';
import type { ReleaseRow } from './store.js';

const TASK = {
  project_id: 'bullpen', title: 'Show the total', description: '', acceptance: '', work_type: 'planned', labels: [], status: 'blocked', version: 3,
  created_by: 'human', created_by_authenticated: true, text_edited_by: 'human', text_edited_by_authenticated: true, events: [],
  blocker: { cause: 'dependency', reason: '', resolution: { owner: 'agent', action: 'ships with next self-deploy' } },
};

function retype(actor: string, actorAuthenticated = true): { kind: string; actor: string; body: string; actor_authenticated: boolean } {
  return { kind: 'updated', actor, body: '{"work_type":"planned"}', actor_authenticated: actorAuthenticated };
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
  const deps: ConfirmDeps = { db, now, judge, workbench, isTrusted: async () => true, mainBundle: async () => ({ dir: '/seed', bundlePath: '/seed/main.bundle', commit: 'a' }), removeBundle: () => undefined, warn: () => undefined };
  const confirm = async (): Promise<string[]> => Object.keys(await confirmTickets(deps, { head: 'a', commits: [], closable: Object.keys(tasks) } as unknown as ReleaseRow));
  return { db, confirm };
}

test('BULLPEN-583: a rewritten or retyped ticket, or one Kevin named in a message, is never judged', async () => {
  const tasks = {
    'BULLPEN-1': {},
    'BULLPEN-2': { text_edited_by: 'bullpen-coord', text_edited_by_authenticated: false },
    'BULLPEN-3': { text_edited_by_authenticated: false },
    'BULLPEN-4': { events: [retype('bullpen-coord')] },
    'BULLPEN-5': { events: undefined },
    'BULLPEN-6': {},
    'BULLPEN-7': { events: [retype('human', false)] },
    'BULLPEN-8': { labels: ['human-only'] },
    'BULLPEN-9': { labels: ['design-choice'] },
    'BULLPEN-95': {},
    'BULLPEN-60': { events: [retype('human')] },
  };
  const run = setup(tasks, async () => ['a']);
  appendEvent(run.db, new Redactor(), { actor: 'kevin', kind: 'message', payload: { text: 'No, bullpen-6 is not what I asked for.' } });
  appendEvent(run.db, new Redactor(), { actor: 'kevin', kind: 'message', payload: { text: 'Hold BULLPEN-94/95 for me.' } });
  assert.deepEqual(await run.confirm(), ['BULLPEN-1', 'BULLPEN-60']);
});

test('BULLPEN-583: judging stops at one limit for the whole release, even when a call never returns', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const judged: string[] = [];
  let started = (): void => undefined;
  const reached = new Promise<void>((resolve) => { started = resolve; });
  const run = setup({ 'BULLPEN-1': {}, 'BULLPEN-2': {}, 'BULLPEN-3': {} }, async ({ ticket }) => {
    judged.push(ticket);
    if (ticket === 'BULLPEN-1') return ['a'];
    started();
    return new Promise<never>(() => undefined);
  });
  const confirmed = run.confirm();
  await reached;
  t.mock.timers.tick(5 * 60_000);
  assert.deepEqual([await confirmed, judged], [['BULLPEN-1'], ['BULLPEN-1', 'BULLPEN-2']]);
});

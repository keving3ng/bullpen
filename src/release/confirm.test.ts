import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createWorkbenchClient } from '../clients/workbench.js';
import { SEED_REPO_NAME } from '../coordinator/guarded-push.js';
import { createGitRunner } from '../coordinator/git.js';
import type { QueryFn } from '../leon/agent.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { confirmTickets, recheckAtSend } from './confirm.js';
import type { ConfirmDeps, Judgement } from './confirm.js';
import type { ReleaseRow } from './store.js';
import { waitsOnRelease } from './close.js';
import { createCloseJudge } from './judge.js';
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

test('BULLPEN-856: a ticket that is not trusted is never judged, and one that stops being trusted after it was judged is not sent', async () => {
  const judged: string[] = [];
  const run = setup({ 'BULLPEN-1': {}, 'BULLPEN-2': { created_by: 'stranger', text_edited_by: 'stranger' }, 'BULLPEN-3': {} }, async ({ ticket }) => {
    judged.push(ticket);
    return DELIVERED;
  });
  run.deps.isTrusted = async ({ createdBy }) => createdBy === 'human';
  const { confirmed } = await run.judgement();
  assert.deepEqual([judged, Object.keys(confirmed)], [['BULLPEN-1', 'BULLPEN-3'], ['BULLPEN-1', 'BULLPEN-3']]);
  run.deps.isTrusted = async ({ id }) => id === 'BULLPEN-1';
  const atSend = await recheckAtSend(run.deps, confirmed);
  assert.deepEqual(Object.keys(atSend()), ['BULLPEN-1']);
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

function seedNaming(ticket: string): { dir: string; head: string } {
  const dir = mkdtempSync(join(tmpdir(), 'confirm-'));
  const repo = join(dir, SEED_REPO_NAME);
  execFileSync('git', ['init', '--quiet', '-b', 'main', repo]);
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  git('commit', '--quiet', '--allow-empty', '-m', 'start');
  writeFileSync(join(repo, 'total.txt'), 'total row\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', `${ticket}: total row`);
  return { dir, head: git('rev-parse', 'HEAD') };
}

test('BULLPEN-738: a judge model that is down or out of allowance leaves the ticket not reached', async () => {
  const { dir, head } = seedNaming('BULLPEN-1');
  const failures: Array<[string, () => SDKMessage]> = [
    ['down', () => { throw new Error('529 overloaded'); }],
    ['out of allowance', () => ({ type: 'result', subtype: 'success', is_error: true, result: 'weekly limit reached' }) as unknown as SDKMessage],
  ];
  for (const [name, answer] of failures) {
    let asked = 0;
    const query: QueryFn = () => (async function* () { asked += 1; yield answer(); })();
    const run = setup(waitingTickets(1), undefined);
    run.deps.judge = createCloseJudge({ db: run.db, redactor: new Redactor(), git: createGitRunner(), query });
    run.deps.mainBundle = async () => ({ dir, bundlePath: join(dir, 'main.bundle'), commit: head });
    const { confirmed, notReached, shortfalls } = await confirmTickets(run.deps, { head, commits: [], closable: ['BULLPEN-1'] } as unknown as ReleaseRow);
    assert.deepEqual([asked, confirmed, notReached, shortfalls['BULLPEN-1']?.why], [1, {}, ['BULLPEN-1'], 'the second agent could not be reached'], name);
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { realFsOps } from '../fs-ops.js';
import { openDatabase } from '../store/db.js';
import { appendEvent, listEvents } from '../store/events.js';
import { insertJob, listJobs, seedBuiltinJobs } from '../store/jobs.js';
import { Redactor } from '../store/redact.js';
import { LEON_SYSTEM_PROMPT } from './persona.js';
import { buildLeonTools } from './tools.js';
import type { LeonToolDeps } from './tools.js';
import { TurnContext } from './turn-context.js';

function unused(): never {
  throw new Error('not used in this test');
}

interface Harness {
  db: DatabaseSync;
  tools: SdkMcpToolDefinition[];
}

function harness(): Harness {
  const db = openDatabase(':memory:');
  seedBuiltinJobs(db, 10);
  const deps: LeonToolDeps = {
    db,
    redactor: new Redactor(),
    questionCheck: async () => false,
    projects: [],
    workbench: { listReady: unused, getTicket: unused, createTicket: unused, updateTicket: unused, claim: unused, heartbeat: unused, release: unused, comment: unused, createDocument: unused, submitDocument: unused, listProjects: unused, listTasks: unused, listComments: unused, getTicketState: unused },
    keg: { serviceStatus: unused },
    selfDeploys: unused,
    secretStoreHealth: unused,
    supervisor: { dispatch: unused, stop: unused, message: unused, activeRuns: () => [] },
    notify: unused,
    turn: new TurnContext(),
    pacer: { status: unused },
    tz: 'America/Toronto',
    memory: { dataDir: '/nonexistent-bullpen-data', fs: realFsOps, exec: unused },
    selfTrustedCreators: [],
    authCutover: async () => ({}),
    ticketStarts: { approvedByKevin: async () => {}, status: async () => 'approved' },
  };
  return { db, tools: buildLeonTools(deps) };
}

async function call(h: Harness, name: string): Promise<{ text: string; isError: boolean }> {
  const tool = h.tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `no tool ${name}`);
  const result = await tool.handler({}, {});
  const first = result.content[0];
  return { text: first !== undefined && first.type === 'text' ? first.text : '', isError: result.isError === true };
}

function triageJobActive(db: DatabaseSync): boolean | undefined {
  return listJobs(db, false).find((job) => job.name === 'backlog-triage')?.active;
}

function triageEvent(h: Harness, ticket: string, action: string, payload: Record<string, unknown> = {}): void {
  appendEvent(h.db, new Redactor(), { actor: 'triage', kind: 'triage', project: 'pour', ticket, payload: { ticket, project: 'pour', action, fields: ['status'], ...payload } });
}

test('triage_status reports on/off, 24 h counts by action and the last 10 decisions as ids only', async () => {
  const h = harness();
  for (let index = 1; index <= 11; index += 1) triageEvent(h, `POUR-${index}`, 'ready');
  triageEvent(h, 'POUR-12', 'duplicate', { duplicateOf: 'POUR-1' });
  triageEvent(h, 'POUR-13', 'blocked', { question: 'Postgres or SQLite?', options: ['Postgres', 'SQLite'] });
  appendEvent(h.db, new Redactor(), { actor: 'triage', kind: 'triage_skipped', project: 'pour', ticket: 'POUR-14', payload: { reason: 'version_conflict' } });
  appendEvent(h.db, new Redactor(), { actor: 'triage', kind: 'triage_run', payload: { triaged: 13, skipped: 1, stuck: 2, stopped: false } });
  const result = await call(h, 'triage_status');
  assert.equal(result.isError, false);
  const status = JSON.parse(result.text) as { active: boolean; schedule: string; stuck: number; last_24h: Record<string, number>; recent: Array<Record<string, string>> };
  assert.equal(status.stuck, 2);
  assert.equal(status.active, true);
  assert.equal(status.schedule, 'every 30m');
  assert.deepEqual(status.last_24h, { ready: 11, duplicate: 1, blocked: 1, skipped: 1 });
  assert.equal(status.recent.length, 10);
  assert.deepEqual(Object.keys(status.recent[0] ?? {}).sort(), ['action', 'project', 'ticket', 'ts']);
  assert.equal(status.recent[0]?.ticket, 'POUR-13');
  assert.equal(result.text.includes('Postgres'), false, 'no question text reaches Leon');
});

test('pause_triage pauses the backlog-triage job and cannot resume it', async () => {
  const h = harness();
  const paused = await call(h, 'pause_triage');
  assert.match(paused.text, /Triage is paused/);
  assert.equal(triageJobActive(h.db), false);
  const logged = listEvents(h.db, 0, 50).filter((event) => event.kind === 'triage_paused');
  assert.deepEqual(logged.map((event) => [event.actor, event.payload]), [['leon', { job: 'backlog-triage' }]]);
  const again = await call(h, 'pause_triage');
  assert.match(again.text, /already paused/);
  assert.equal(triageJobActive(h.db), false);
});

test('pause_triage only touches the built-in triage job', async () => {
  const h = harness();
  insertJob(h.db, { name: 'other', kind: 'prompt', schedule: 'daily 09:00', prompt: 'x', delivery: 'none', active: true, directiveId: undefined });
  await call(h, 'pause_triage');
  assert.deepEqual(listJobs(h.db, false).filter((job) => !job.active).map((job) => job.name), ['backlog-triage']);
});

test('pause_triage refuses when there is no triage job', async () => {
  const h = harness();
  h.db.prepare("DELETE FROM jobs WHERE name = 'backlog-triage'").run();
  assert.match((await call(h, 'pause_triage')).text, /^refused/);
});

test('Leon\'s prompt: #0 covers every Ready ticket, Tess triages, Leon only reports and pauses', () => {
  assert.match(LEON_SYSTEM_PROMPT, /It covers every Ready ticket/);
  assert.match(LEON_SYSTEM_PROMPT, /never move a ticket to Ready yourself/);
  assert.match(LEON_SYSTEM_PROMPT, /You never triage/);
  for (const name of ['triage_status', 'pause_triage']) assert.ok(LEON_SYSTEM_PROMPT.includes(name), name);
});

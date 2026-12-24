import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { createKegTicketStartsClient } from '../clients/keg-ticket-starts.js';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import type { DispatchRequest, RunSummary } from '../coordinator/supervisor.js';
import { createDirective, linkTicket, seedDirectiveZero, setDirectiveActive } from '../directives.js';
import { placeHold } from '../holds.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import { createTicketStartGate, START_TEXT_CHANGED_OUTCOME } from '../ticket-starts.js';
import { ticketFingerprint } from '../triage/approval.js';
import type { PacerDecision } from '../usage/pacer.js';
import { runHeartbeat } from './heartbeat.js';
import { SELF_START_WINDOW_ENDS } from './self-start-window.js';
import type { HeartbeatDeps, HeartbeatResult } from './heartbeat.js';

/** BULLPEN-74, end to end in code: the heartbeat, the start gate and the Keg client against a fake Keg and Workbench. */

/** One run at a time by day, as these tests were written; the config default is three. */
const ONE_RUN_BY_DAY = { daytime: 1, sprint: 5 };

const NOW = new Date('2026-12-07T17:00:00Z');
const ALLOW: PacerDecision = { allow: true, band: 'daytime' };
const DENY: PacerDecision = { allow: false, band: 'daytime', reason: 'daytime_reserve', retryAt: undefined };
const PROJECTS: ProjectConfig[] = [
  { name: 'bullpen', kind: 'code', workbenchProject: 'bullpen', repo: 'r', testCommand: ['t'], deploy: { kind: 'none' } },
  { name: 'workbench', kind: 'code', workbenchProject: 'bench', repo: 'r', testCommand: ['t'], deploy: { kind: 'none' } },
  { name: 'kegclaude', kind: 'docs', workbenchProject: 'agentconfig', repo: 'r', testCommand: [], deploy: { kind: 'none' } },
  { name: 'infra', kind: 'code', workbenchProject: 'infra', repo: 'r', testCommand: ['t'], deploy: { kind: 'none' } },
  { name: 'overpour', kind: 'code', workbenchProject: 'pour', repo: 'r', testCommand: ['t'], deploy: { kind: 'none' } },
];

interface KegStart {
  id: string;
  task_id: string;
  project_id: string;
  fingerprint: string;
  state: string;
}

/** post_times_out: Keg makes the request, but Bullpen never gets the answer. */
type KegMode = 'up' | 'down' | 'without_api' | 'post_times_out';

interface World {
  db: DatabaseSync;
  redactor: Redactor;
  deps: HeartbeatDeps;
  tickets: Map<string, WorkbenchTicket>;
  starts: KegStart[];
  keg: { mode: KegMode; posts: number; auto?: boolean };
  blocks: Array<{ id: string; patch: Record<string, unknown> }>;
  active: RunSummary[];
  dispatched: DispatchRequest[];
  prompts: string[];
  add(id: string, projectId: string, overrides?: Partial<WorkbenchTicket>): void;
  edit(id: string, overrides: Partial<WorkbenchTicket>): void;
  /** Kevin's tap on the pending request of this ticket. */
  tap(id: string, state: 'approved' | 'denied'): void;
  beat(): Promise<HeartbeatResult>;
  asked(): string[];
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Keg's side of the INFRA-91 contract. */
function fakeKegFetch(starts: KegStart[], keg: World['keg'], tickets: Map<string, WorkbenchTicket>): typeof fetch {
  return async (input, init) => {
    if (keg.mode === 'down') throw new Error('connect ECONNREFUSED');
    if (keg.mode === 'without_api') return json(404, { error: 'not found' });
    const path = new URL(String(input)).pathname;
    for (const start of starts) {
      const ticket = tickets.get(start.task_id);
      const stale = ticket?.status !== 'ready' || ticketFingerprint(ticket) !== start.fingerprint;
      if (start.state === 'pending' && stale) start.state = 'superseded';
    }
    if (init?.method === 'GET' && path === '/api/ticket-starts') return json(200, { items: [...starts].reverse() });
    if (init?.method === 'GET') {
      const found = starts.find((start) => path === `/api/ticket-starts/${start.id}`);
      return found === undefined ? json(404, { error: 'unknown request', code: 'start_not_found' }) : json(200, found);
    }
    keg.posts += 1;
    const body = JSON.parse(String(init?.body)) as { task_id: string; fingerprint: string };
    const ticket = tickets.get(body.task_id);
    if (ticket === undefined || ticket.status !== 'ready' || ticketFingerprint(ticket) !== body.fingerprint) return json(409, { error: 'refused', code: 'start_refused' });
    const same = starts.find((start) => start.task_id === body.task_id && start.fingerprint === body.fingerprint && ['pending', 'approved'].includes(start.state));
    if (same !== undefined) return json(200, same);
    // Keg's INFRA-123 rule, when the fake Keg has it on: an authenticated trusted creator is approved with no tap and no queue.
    const auto = keg.auto === true && (['human', 'claude-mac'].includes(ticket.createdBy) || (ticket.projectId === 'bench' && ticket.createdBy === 'codex-mac')) &&
      ticket.createdByAuthenticated === true && !ticket.labels.includes('security');
    if (auto) {
      const approved = { id: `start-${starts.length + 1}`, task_id: ticket.id, project_id: ticket.projectId, fingerprint: body.fingerprint, state: 'approved' };
      starts.push(approved);
      return json(201, approved);
    }
    const pending = starts.find((start) => start.project_id === ticket.projectId && start.state === 'pending');
    if (pending !== undefined) return json(409, { error: 'another start is pending', code: 'start_pending', pending });
    const created = { id: `start-${starts.length + 1}`, task_id: ticket.id, project_id: ticket.projectId, fingerprint: body.fingerprint, state: 'pending' };
    starts.push(created);
    if (keg.mode === 'post_times_out') throw new Error('timed out');
    return json(201, created);
  };
}

function notUsed(): never {
  throw new Error('not used');
}

function world(): World {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  const redactor = new Redactor();
  const tickets = new Map<string, WorkbenchTicket>();
  const starts: KegStart[] = [];
  const keg: World['keg'] = { mode: 'up', posts: 0 };
  const blocks: World['blocks'] = [];
  const active: RunSummary[] = [];
  const dispatched: DispatchRequest[] = [];
  const prompts: string[] = [];
  const read = (id: string): WorkbenchTicket => {
    const ticket = tickets.get(id);
    if (ticket === undefined) throw new Error(`no ticket ${id}`);
    return ticket;
  };
  const edit = (id: string, overrides: Partial<WorkbenchTicket>): void => {
    const ticket = read(id);
    tickets.set(id, { ...ticket, ...overrides, version: ticket.version + 1 });
  };
  const workbench: WorkbenchClient = {
    listReady: async (projectId) => [...tickets.values()].filter((ticket) => ticket.projectId === projectId && ticket.status === 'ready'),
    getTicket: async (id) => read(id),
    updateTicket: async (id, version, patch) => {
      if (read(id).version !== version) throw new Error('version conflict');
      blocks.push({ id, patch });
      edit(id, { status: String(patch['status']) });
      return read(id);
    },
    createTicket: notUsed, claim: notUsed, heartbeat: notUsed, release: notUsed, comment: notUsed, createDocument: notUsed,
    submitDocument: notUsed, listProjects: notUsed, listTasks: notUsed, listComments: notUsed, getTicketState: notUsed,
  };
  const client = createKegTicketStartsClient({ baseUrl: 'http://keg.test', agent: 'bullpen', fetch: fakeKegFetch(starts, keg, tickets), getToken: async () => 'token' });
  const deps: HeartbeatDeps = {
    runLimits: ONE_RUN_BY_DAY,
    db, redactor, tz: 'UTC', projects: PROJECTS, workbench,
    supervisor: { activeRuns: () => active, apiCreditReady: async () => false },
    pacer: { admit: async () => ALLOW },
    selfTrustedCreators: [],
    authCutover: async () => ({}),
    hasKegToken: async () => true,
    keg: { serviceStatus: notUsed },
    leon: { handle: async (text) => { prompts.push(text); return ''; } },
    now: () => NOW,
    ticketStarts: createTicketStartGate({ db, redactor, keg: client, workbench, now: () => NOW }),
    dispatcher: {
      dispatch: async (request) => {
        dispatched.push(request);
        edit(request.ticket, { status: 'in_progress' });
        active.push({ runId: `run-${request.ticket}`, project: request.project, ticket: request.ticket, directiveId: 0, status: 'running', startedAt: NOW.toISOString() });
        return { ok: true, directiveId: 0, runId: `run-${request.ticket}` };
      },
    },
  };
  return {
    db, redactor, deps, tickets, starts, keg, blocks, active, dispatched, prompts, edit,
    add: (id, projectId, overrides = {}) => {
      tickets.set(id, { id, projectId, title: `title ${id}`, description: 'd', acceptance: 'a', status: 'ready', version: 1, labels: [], priority: 2, createdBy: 'human', ...overrides });
    },
    tap: (id, state) => {
      const pending = starts.find((start) => start.task_id === id && start.state === 'pending');
      assert.ok(pending, `no pending request for ${id}`);
      // A denial also ends earlier approvals of the same ticket.
      for (const start of starts) if (state === 'denied' && start.task_id === id && start.state === 'approved') start.state = 'superseded';
      pending.state = state;
    },
    beat: () => runHeartbeat(deps),
    asked: () => starts.map((start) => start.task_id),
  };
}

function endRun(w: World, ticket: string, outcome: string): void {
  w.active.length = 0;
  w.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES (?, 'bullpen', ?, 0, 'ended', ?, ?, ?)")
    .run(`ended-${ticket}-${outcome}`, ticket, NOW.toISOString(), NOW.toISOString(), outcome);
}

function errorStages(db: DatabaseSync): unknown[] {
  return db.prepare("SELECT json_extract(payload, '$.stage') AS stage FROM events WHERE kind = 'error'").all().map((row) => row['stage']);
}

function tickets(w: World): string[] {
  return w.dispatched.map((request) => request.ticket);
}

test('each protected project is asked about once and starts nothing without an answer; other projects start as before', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  w.add('BENCH-1', 'bench');
  w.add('AGENTCONFIG-1', 'agentconfig');
  w.add('INFRA-1', 'infra'); // BULLPEN-375: the infra project is protected too
  w.add('POUR-1', 'pour');
  for (let i = 0; i < 3; i += 1) await w.beat();
  assert.deepEqual(w.dispatched, [{ project: 'overpour', ticket: 'POUR-1', directiveId: 0, priority: 2, autonomous: true }]);
  assert.deepEqual(w.asked(), ['BULLPEN-1', 'BENCH-1', 'AGENTCONFIG-1', 'INFRA-1']);
  assert.equal(w.keg.posts, 4);
  // Leon hears about the overpour start only: no reminder about the waiting tickets.
  assert.equal(w.prompts.length, 1);
  assert.doesNotMatch(w.prompts.join('\n'), /BULLPEN-1|BENCH-1|AGENTCONFIG-1|INFRA-1/);
});

test('an approved ticket is started with the approved fingerprint', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  await w.beat();
  w.tap('BULLPEN-1', 'approved');
  const fingerprint = w.starts[0]?.fingerprint;
  const result = await w.beat();
  assert.deepEqual(w.dispatched, [{ project: 'bullpen', ticket: 'BULLPEN-1', directiveId: 0, priority: 2, autonomous: true, approvedFingerprint: fingerprint }]);
  assert.equal(result.started?.[0]?.ticket, 'BULLPEN-1');
});

test('one open question per project, and an approved ticket goes ahead of asking about a more urgent one', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  await w.beat();
  w.add('BULLPEN-2', 'bullpen', { priority: 0 });
  await w.beat();
  assert.deepEqual(w.asked(), ['BULLPEN-1']);
  w.tap('BULLPEN-1', 'approved');
  w.deps.pacer = { admit: async () => DENY };
  await w.beat();
  assert.deepEqual(w.asked(), ['BULLPEN-1'], 'the usage limit holds the approved ticket, and nothing else is asked');
  assert.deepEqual(tickets(w), []);
  w.deps.pacer = { admit: async () => ALLOW };
  await w.beat();
  assert.deepEqual(tickets(w), ['BULLPEN-1']);
  assert.deepEqual(w.asked(), ['BULLPEN-1'], 'a busy project is not asked about');
});

test('409 start_pending from a request Bullpen did not record is waited out, not logged as an error', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  w.add('BULLPEN-2', 'bullpen', { priority: 3 });
  const second = w.tickets.get('BULLPEN-2');
  assert.ok(second);
  w.starts.push({ id: 'other', task_id: 'BULLPEN-2', project_id: 'bullpen', fingerprint: ticketFingerprint(second), state: 'pending' });
  await w.beat();
  assert.deepEqual(w.asked(), ['BULLPEN-2']);
  assert.deepEqual(errorStages(w.db), []);
});

test('a denial blocks the ticket once; moved back to Ready it is asked about again', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  await w.beat();
  w.tap('BULLPEN-1', 'denied');
  await w.beat();
  await w.beat();
  assert.deepEqual(w.blocks, [{
    id: 'BULLPEN-1',
    patch: {
      status: 'blocked',
      blocker: { cause: 'user_input', reason: 'Denied by Kevin in keg-stamper', resolution: { owner: 'user', action: 'Move the ticket back to Ready to be asked again' } },
    },
  }]);
  w.edit('BULLPEN-1', { status: 'ready' });
  await w.beat();
  await w.beat();
  assert.deepEqual(w.asked(), ['BULLPEN-1', 'BULLPEN-1']);
  assert.equal(w.blocks.length, 1);
  w.tap('BULLPEN-1', 'approved');
  await w.beat();
  assert.deepEqual(tickets(w), ['BULLPEN-1']);
});

test('a denial that cannot be written is retried, and the ticket is not asked about meanwhile', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  await w.beat();
  w.tap('BULLPEN-1', 'denied');
  const gate = w.deps.workbench.updateTicket;
  w.deps.workbench.updateTicket = async () => { throw new Error('workbench down'); };
  await w.beat();
  assert.deepEqual(errorStages(w.db), ['ticket_start_answer']);
  assert.deepEqual(w.asked(), ['BULLPEN-1']);
  w.deps.workbench.updateTicket = gate;
  await w.beat();
  assert.equal(w.tickets.get('BULLPEN-1')?.status, 'blocked');
});

test('a denial of text that has changed since does not block the ticket: Kevin is asked about the new text', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  await w.beat();
  w.tap('BULLPEN-1', 'denied');
  w.edit('BULLPEN-1', { description: 'better' });
  await w.beat();
  assert.deepEqual(w.blocks, []);
  assert.deepEqual(w.asked(), ['BULLPEN-1', 'BULLPEN-1']);
});

test('editing the title, description or acceptance voids an approval; Kevin is asked again', async () => {
  for (const field of ['title', 'description', 'acceptance'] as const) {
    const w = world();
    w.add('BULLPEN-1', 'bullpen');
    await w.beat();
    w.tap('BULLPEN-1', 'approved');
    w.edit('BULLPEN-1', { [field]: 'something else' });
    await w.beat();
    assert.deepEqual(w.dispatched, [], field);
    assert.deepEqual(w.asked(), ['BULLPEN-1', 'BULLPEN-1'], field);
  }
});

test('an approval survives an interrupted run: no second question, and Leon is offered the ticket', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  await w.beat();
  w.tap('BULLPEN-1', 'approved');
  await w.beat();
  endRun(w, 'BULLPEN-1', 'interrupted');
  w.edit('BULLPEN-1', { status: 'ready' });
  await w.beat();
  assert.deepEqual(w.asked(), ['BULLPEN-1']);
  assert.deepEqual(tickets(w), ['BULLPEN-1'], 'a run that ended without done in the last 24 h is left to Leon, as everywhere');
  assert.match(w.prompts.at(-1)?.split('Admissible Ready tickets')[1] ?? '', /BULLPEN-1/);
  w.db.prepare('DELETE FROM runs').run();
  await w.beat();
  assert.deepEqual(tickets(w), ['BULLPEN-1', 'BULLPEN-1']);
  assert.equal(w.starts.length, 1);
});

test('a run handed back because the text changed at the claim is asked about at once', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  endRun(w, 'BULLPEN-1', START_TEXT_CHANGED_OUTCOME);
  await w.beat();
  assert.deepEqual(w.asked(), ['BULLPEN-1']);
});

test('Keg down or without the API: nothing protected starts, even once approved, it is logged, and other projects go on', async () => {
  for (const mode of ['down', 'without_api'] as const) {
    const w = world();
    w.add('BULLPEN-1', 'bullpen');
    w.add('BENCH-1', 'bench');
    await w.beat();
    w.tap('BULLPEN-1', 'approved');
    w.add('POUR-1', 'pour');
    w.add('AGENTCONFIG-1', 'agentconfig');
    w.keg.mode = mode;
    await w.beat();
    assert.deepEqual(tickets(w), ['POUR-1'], mode);
    assert.ok(errorStages(w.db).includes('ticket_start_read'), mode);
    assert.ok(errorStages(w.db).includes('ticket_start_ask'), mode);
    w.keg.mode = 'up';
    await w.beat();
    assert.deepEqual(tickets(w), ['POUR-1', 'BULLPEN-1'], mode);
  }
});

test('a POST that timed out after Keg messaged Kevin: his answer still counts, and he is not asked twice', async () => {
  for (const answer of ['denied', 'approved'] as const) {
    const w = world();
    w.add('BULLPEN-1', 'bullpen');
    w.keg.mode = 'post_times_out';
    await w.beat();
    w.keg.mode = 'up';
    w.tap('BULLPEN-1', answer);
    await w.beat();
    assert.equal(w.tickets.get('BULLPEN-1')?.status, answer === 'denied' ? 'blocked' : 'ready', answer);
    await w.beat();
    assert.deepEqual(tickets(w), answer === 'denied' ? [] : ['BULLPEN-1'], answer);
    assert.deepEqual(w.asked(), ['BULLPEN-1'], answer);
    assert.equal(w.keg.posts, 1, answer);
  }
});

test('a later denial ends an earlier approval: reverting the text does not revive it', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  await w.beat();
  w.tap('BULLPEN-1', 'approved');
  w.edit('BULLPEN-1', { description: 'edited' });
  await w.beat();
  w.tap('BULLPEN-1', 'denied');
  await w.beat();
  w.edit('BULLPEN-1', { description: 'd', status: 'ready' });
  await w.beat();
  assert.deepEqual(w.dispatched, []);
  assert.deepEqual(w.asked(), ['BULLPEN-1', 'BULLPEN-1', 'BULLPEN-1']);
});

test('a request Keg no longer has is asked again', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  await w.beat();
  w.starts.length = 0;
  await w.beat();
  assert.deepEqual(w.asked(), ['BULLPEN-1']);
  assert.equal(w.keg.posts, 2);
});

test('an answer about another ticket is never taken as an approval', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  await w.beat();
  const start = w.starts[0];
  assert.ok(start);
  Object.assign(start, { state: 'approved', task_id: 'BULLPEN-9' });
  await w.beat();
  assert.deepEqual(w.dispatched, []);
});

test('tickets that cannot start anyway are passed over; a usage-limit refusal still asks', async () => {
  const w = world();
  w.deps.pacer = { admit: async () => DENY };
  w.add('BULLPEN-1', 'bullpen', { labels: ['human-step'], priority: 0 });
  w.add('BULLPEN-2', 'bullpen', { createdBy: 'stranger', priority: 0 });
  w.add('BULLPEN-3', 'bullpen', { externalSource: true, priority: 0 });
  w.add('BULLPEN-4', 'bullpen', { blockedBy: ['BULLPEN-9'], priority: 0 });
  w.add('BULLPEN-5', 'bullpen', { priority: 0 });
  placeHold(w.db, w.redactor, { ticket: 'BULLPEN-5', reason: 'wait', actor: 'kevin', until: undefined, now: NOW });
  w.add('BULLPEN-6', 'bullpen', { priority: 0 });
  endRun(w, 'BULLPEN-6', 'blocked');
  w.add('BULLPEN-7', 'bullpen', { priority: 0 });
  for (let i = 0; i < 3; i += 1) {
    w.db.prepare("INSERT INTO events (ts, actor, kind, ticket, payload) VALUES (?, 'supervisor', 'dispatch', 'BULLPEN-7', '{\"auto\":true}')").run(NOW.toISOString());
  }
  w.add('BULLPEN-8', 'bullpen', { priority: 3 });
  await w.beat();
  assert.deepEqual(w.asked(), ['BULLPEN-8']);
  assert.deepEqual(w.dispatched, []);
});

test('/revoke 0 stops the question and an approved start', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  await w.beat();
  w.tap('BULLPEN-1', 'approved');
  w.add('BENCH-1', 'bench');
  setDirectiveActive(w.db, 0, false);
  await w.beat();
  assert.deepEqual(w.dispatched, []);
  assert.deepEqual(w.asked(), ['BULLPEN-1']);
});

test('a ticket under another directive is asked about too, and once approved is left to Leon', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  linkTicket(w.db, 'BULLPEN-1', createDirective(w.db, w.redactor, 'standing', 'Keep deps current').id);
  await w.beat();
  w.tap('BULLPEN-1', 'approved');
  await w.beat();
  assert.deepEqual(w.dispatched, []);
  assert.match(w.prompts.at(-1)?.split('Admissible Ready tickets')[1] ?? '', /BULLPEN-1/);
});

test('BULLPEN-291: supervised Workbench work stays out of automatic start requests', async () => {
  const w = world();
  w.keg.auto = true;
  w.deps.selfTrustedCreators = ['codex-mac'];
  const creator = { createdBy: 'codex-mac', createdByAuthenticated: true };
  w.add('BENCH-1', 'bench', { ...creator, labels: ['security'] });
  await w.beat();
  w.add('BENCH-2', 'bench', creator);
  for (let i = 0; i < 3; i += 1) await w.beat();
  assert.deepEqual(w.asked(), ['BENCH-2']);
  assert.deepEqual(tickets(w), ['BENCH-2']);
  assert.equal(w.dispatched[0]?.approvedFingerprint, w.starts.find((start) => start.task_id === 'BENCH-2')?.fingerprint);
});

test('BULLPEN-287: a renamed Workbench still needs approval and rechecks held labels', async () => {
  const w = world();
  w.deps.projects = [{ name: 'wb', kind: 'code', workbenchProject: 'bench', repo: 'r', testCommand: ['t'], deploy: { kind: 'none' } }];
  w.add('BENCH-1', 'bench', { createdByAuthenticated: true });
  await w.beat();
  assert.deepEqual(w.dispatched, []);
  w.tap('BENCH-1', 'approved');
  w.edit('BENCH-1', { labels: ['security'] });
  await w.beat();
  assert.deepEqual(w.dispatched, []);
  w.edit('BENCH-1', { labels: [] });
  await w.beat();
  assert.deepEqual(tickets(w), ['BENCH-1']);
});

test('BULLPEN-126: with the flag on, a trusted-creator ticket is asked for and starts with no tap while another start waits; an untrusted one still queues', async () => {
  const cases: Array<[string, boolean, string[], string[]]> = [
    ['flag off: one start asked at a time', false, ['BULLPEN-1'], []],
    ['flag on: the trusted ticket is asked for beside the waiting one and starts', true, ['BULLPEN-1', 'BULLPEN-2'], ['BULLPEN-2']],
  ];
  for (const [name, flag, asked, started] of cases) {
    const w = world();
    w.keg.auto = true;
    w.deps.trustedStarts = flag;
    w.add('BULLPEN-1', 'bullpen', { createdBy: 'human', createdByAuthenticated: false });
    w.add('BULLPEN-2', 'bullpen', { priority: 3, createdBy: 'claude-mac', createdByAuthenticated: true });
    w.add('BULLPEN-3', 'bullpen', { priority: 3, createdBy: 'human', createdByAuthenticated: false });
    for (let i = 0; i < 3; i += 1) await w.beat();
    assert.deepEqual(w.asked(), asked, name);
    assert.deepEqual(tickets(w), started, name);
  }
});

test('BULLPEN-126: with the flag on, a human-held label, an unauthenticated creator or an old Keg (409) still waits for Kevin', async () => {
  const cases: Array<[string, Partial<WorkbenchTicket>, boolean]> = [
    ['security label', { createdBy: 'human', createdByAuthenticated: true, labels: ['security'] }, true],
    ['unauthenticated', { createdBy: 'human', createdByAuthenticated: false }, true],
    ['Keg without auto-approval', { createdBy: 'human', createdByAuthenticated: true }, false],
  ];
  for (const [name, overrides, kegAuto] of cases) {
    const w = world();
    w.keg.auto = kegAuto;
    w.deps.trustedStarts = true;
    w.add('BULLPEN-1', 'bullpen', { createdBy: 'human', createdByAuthenticated: false });
    w.add('BULLPEN-2', 'bullpen', { priority: 3, ...overrides });
    for (let i = 0; i < 3; i += 1) await w.beat();
    assert.deepEqual(tickets(w), [], name);
    assert.equal(w.starts.every((start) => start.state === 'pending'), true, name);
  }
});

/** BULLPEN-267's text as Kevin granted it in the BULLPEN-326 start window. */
const GRANTED_267: Partial<WorkbenchTicket> = {
  title: 'Show Leon where work waits between implementation and healthy release',
  description: 'Approved process review #8 (Dec 19). Reuse the BULLPEN-96 scoreboard history in briefings. Separate queued, active, implemented and verified, waiting for release, live and external waits.',
  acceptance: 'Show stage counts and median implementation and release waits with time windows. Verify five ticket timelines including a retry and a failed release. Count each ticket once per stage, mark missing times unknown and never label a merge live.',
};

test('BULLPEN-330: the start window reads Keg\'s list at any text: a request Bullpen has not read (denied or waiting) or an unreadable list refuses it', async () => {
  const cases: Array<[string, (w: World) => void, string[]]> = [
    ['nothing at Keg: the window starts it', () => undefined, ['BULLPEN-267']],
    ['denied at an earlier text, answer not read yet', (w) => w.starts.push({ id: 'old', task_id: 'BULLPEN-267', project_id: 'bullpen', fingerprint: 'earlier-text', state: 'denied' }), []],
    ['denied after an earlier start, answer not read yet', (w) => w.starts.push({ id: 'old', task_id: 'BULLPEN-267', project_id: 'bullpen', fingerprint: ticketFingerprint(w.tickets.get('BULLPEN-267') as WorkbenchTicket), state: 'denied' }), []],
    ['waiting for Kevin, request not recorded', (w) => w.starts.push({ id: 'old', task_id: 'BULLPEN-267', project_id: 'bullpen', fingerprint: ticketFingerprint(w.tickets.get('BULLPEN-267') as WorkbenchTicket), state: 'pending' }), []],
    ['Keg list unreadable', (w) => { w.keg.mode = 'down'; }, []],
  ];
  for (const [name, arrange, started] of cases) {
    const w = world();
    w.add('BULLPEN-267', 'bullpen', GRANTED_267);
    arrange(w);
    await w.beat();
    assert.deepEqual(tickets(w), started, name);
    if (w.keg.mode === 'down') assert.ok(errorStages(w.db).includes('ticket_start_list'), name);
  }
});

test('BULLPEN-326: the start window starts only a granted Bullpen ticket from a trusted creator, before its end, with no sensitive change', async () => {
  const cases: Array<[string, (w: World) => void, string[]]> = [
    ['granted Bullpen ticket in the window', (w) => w.add('BULLPEN-267', 'bullpen', GRANTED_267), ['BULLPEN-267']],
    ['window end passed', (w) => { w.add('BULLPEN-267', 'bullpen', GRANTED_267); w.deps.now = () => SELF_START_WINDOW_ENDS; }, []],
    ['untrusted creator, same granted text', (w) => w.add('BULLPEN-267', 'bullpen', { ...GRANTED_267, createdBy: 'stranger' }), []],
    ['another protected project (workbench), trusted creator, same id and text', (w) => w.add('BULLPEN-267', 'bench', { ...GRANTED_267, createdByAuthenticated: true }), []],
    ['sensitive label added', (w) => w.add('BULLPEN-267', 'bullpen', { ...GRANTED_267, labels: ['tokens'] }), []],
    ['sensitive text added', (w) => w.add('BULLPEN-267', 'bullpen', { ...GRANTED_267, description: `${String(GRANTED_267.description)} Also print the deploy token.` }), []],
  ];
  for (const [name, arrange, started] of cases) {
    const w = world();
    arrange(w);
    await w.beat();
    assert.deepEqual(tickets(w), started, name);
    // The window start is flagged so the supervisor logs it (self_start_window); nothing else carries the flag.
    assert.deepEqual(w.dispatched.map((request) => request.selfStartWindow === true), started.map(() => true), name);
    assert.ok(w.dispatched.every((request) => request.autonomous), `${name}: BULLPEN-426: automatic, so a waiting release holds it`);
  }
});

test('a labelled ticket the heartbeat sees is blocked in Workbench, and never started', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen', { labels: ['human-step'], priority: 0 });
  await w.beat();
  assert.deepEqual(w.blocks.map((block) => block.id), ['BULLPEN-1']);
  assert.deepEqual(w.dispatched, []);
});

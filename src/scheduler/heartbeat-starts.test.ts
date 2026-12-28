import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { createWorkbenchAskClient } from '../clients/workbench.js';
import { approveTapReply, postOpenAsks } from '../messaging/boardroom-asks.js';
import { createKegTicketStartsClient } from '../clients/keg-ticket-starts.js';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import type { DispatchRequest, RunSummary } from '../coordinator/supervisor.js';
import { createDirective, linkTicket, seedDirectiveZero, setDirectiveActive } from '../directives.js';
import { placeHold } from '../holds.js';
import type { Notice } from '../messaging/notifier.js';
import { openDatabase } from '../store/db.js';
import { appendEvent, listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { START_TEXT_CHANGED_OUTCOME } from '../run-outcomes.js';
import { createTicketStartGate, START_UNAPPROVED_REASON } from '../ticket-starts.js';
import { ticketFingerprint } from '../triage/approval.js';
import type { PacerDecision } from '../usage/pacer.js';
import { publicEvent } from '../web/chat-privacy.js';
import { queueView } from '../web/heartbeat-view.js';
import { runHeartbeat } from './heartbeat.js';
import { createOrderingSweeper } from './inferred-order.js';
import { MAX_START_CHECKS } from './auto-dispatch.js';
import { recordTicketStart } from '../store/ticket-starts.js';
import { checkDigest, verdictDigest } from './self-start-rule.js';
import type { HeartbeatDeps, HeartbeatResult } from './heartbeat.js';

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
  decided_by?: string;
}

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
  notices: Notice[];
  add(id: string, projectId: string, overrides?: Partial<WorkbenchTicket>): void;
  edit(id: string, overrides: Partial<WorkbenchTicket>): void;
  tap(id: string, state: 'approved' | 'denied'): void;
  beat(): Promise<HeartbeatResult>;
  asked(): string[];
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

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
    const auto = keg.auto === true && (['human', 'claude-mac'].includes(ticket.createdBy) || (ticket.projectId === 'bench' && ticket.createdBy === 'codex-mac')) &&
      ticket.createdByAuthenticated === true && !ticket.labels.includes('security');
    if (auto) {
      const approved = { id: `start-${starts.length + 1}`, task_id: ticket.id, project_id: ticket.projectId, fingerprint: body.fingerprint, state: 'approved', decided_by: 'auto' };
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
  const notices: Notice[] = [];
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
    listBlocked: async () => [],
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
    ticketStarts: createTicketStartGate({ notify: async (notice) => { notices.push(notice); }, db, redactor, keg: client, workbench, now: () => NOW }),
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
    db, redactor, deps, tickets, starts, keg, blocks, active, dispatched, prompts, notices, edit,
    add: (id, projectId, overrides = {}) => {
      tickets.set(id, { id, projectId, title: `title ${id}`, description: 'd', acceptance: 'a', status: 'ready', version: 1, labels: [], priority: 2, createdBy: 'human', textEditedBy: 'human', textEditedByAuthenticated: true, ...overrides });
    },
    tap: (id, state) => {
      const pending = starts.find((start) => start.task_id === id && start.state === 'pending');
      assert.ok(pending, `no pending request for ${id}`);
      for (const start of starts) if (state === 'denied' && start.task_id === id && start.state === 'approved') start.state = 'superseded';
      pending.state = state;
      pending.decided_by = 'kevin';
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

test('each protected project is asked about once and starts nothing without an answer; other projects start as before (BULLPEN-375)', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen');
  w.add('BENCH-1', 'bench');
  w.add('AGENTCONFIG-1', 'agentconfig');
  w.add('INFRA-1', 'infra');
  w.add('POUR-1', 'pour');
  for (let i = 0; i < 3; i += 1) await w.beat();
  assert.deepEqual(w.dispatched, [{ project: 'overpour', ticket: 'POUR-1', directiveId: 0, priority: 2, autonomous: true }]);
  assert.deepEqual(w.asked(), ['BULLPEN-1', 'BENCH-1', 'AGENTCONFIG-1', 'INFRA-1']);
  assert.equal(w.keg.posts, 4);
  assert.equal(w.prompts.length, 0, 'BULLPEN-536: neither the asked-about tickets nor the start wake Leon');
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

test('an approval survives a run that ended: no second question; BULLPEN-704: an interrupted one starts again, a failed one is offered to Leon', async () => {
  for (const [outcome, restarted] of [['interrupted', true], ['failed', false]] as const) {
    const w = world();
    w.add('BULLPEN-1', 'bullpen');
    await w.beat();
    w.tap('BULLPEN-1', 'approved');
    await w.beat();
    endRun(w, 'BULLPEN-1', outcome);
    w.edit('BULLPEN-1', { status: 'ready' });
    await w.beat();
    assert.deepEqual(w.asked(), ['BULLPEN-1'], outcome);
    assert.deepEqual(tickets(w), restarted ? ['BULLPEN-1', 'BULLPEN-1'] : ['BULLPEN-1'], outcome);
    if (!restarted) {
      assert.match(w.prompts.at(-1)?.split('Admissible Ready tickets')[1] ?? '', /BULLPEN-1/);
      w.db.prepare('DELETE FROM runs').run();
      await w.beat();
    }
    assert.deepEqual(tickets(w), ['BULLPEN-1', 'BULLPEN-1'], outcome);
    assert.equal(w.starts.length, 1, outcome);
  }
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
    w.deps.runLimits = { daytime: 2, sprint: 2 };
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
    const answered = w.db.prepare("SELECT json_extract(payload, '$.decidedBy') AS by FROM events WHERE kind = 'ticket_start' AND json_extract(payload, '$.state') = ?").get(answer);
    assert.equal(answered?.['by'], 'kevin', 'BULLPEN-584: the count of asks needs to know who answered');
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
  judgeWith(w, () => 'ordinary');
  for (let i = 0; i < 3; i += 1) await w.beat();
  assert.deepEqual(w.asked(), []);
  assert.deepEqual(tickets(w), ['BENCH-2']);
  assert.equal(w.dispatched[0]?.selfStart, true);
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
    ['flag off: one start asked at a time', false, ['INFRA-1'], []],
    ['flag on: the trusted ticket is asked for beside the waiting one and starts', true, ['INFRA-1', 'INFRA-2'], ['INFRA-2']],
  ];
  for (const [name, flag, asked, started] of cases) {
    const w = world();
    w.keg.auto = true;
    w.deps.trustedStarts = flag;
    w.add('INFRA-1', 'infra', { createdBy: 'human', createdByAuthenticated: false });
    w.add('INFRA-2', 'infra', { priority: 3, createdBy: 'claude-mac', createdByAuthenticated: true });
    w.add('INFRA-3', 'infra', { priority: 3, createdBy: 'human', createdByAuthenticated: false });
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

const TRUSTED: Partial<WorkbenchTicket> = { createdBy: 'human', createdByAuthenticated: true };

function judgeWith(w: World, judge: (ticket: WorkbenchTicket) => 'ordinary' | 'sensitive' | 'unclear' | 'failed'): string[] {
  const checked: string[] = [];
  w.deps.selfStartCheck = async (ticket) => {
    checked.push(ticket.id);
    const verdict = judge(ticket);
    appendEvent(w.db, w.redactor, { actor: 'start-check', kind: 'self_start_check', ticket: ticket.id, payload: { digest: verdictDigest(ticket), verdict } });
    return verdict;
  };
  return checked;
}

test('BULLPEN-419: an ordinary Bullpen ticket from a trusted creator starts without a tap; every other one asks Kevin and starts nothing', async () => {
  const cases: Array<[string, (w: World) => void, string[]]> = [
    ['ordinary, from Kevin', (w) => w.add('BULLPEN-1', 'bullpen', TRUSTED), ['BULLPEN-1']],
    ['ordinary, from claude-mac', (w) => w.add('BULLPEN-1', 'bullpen', { ...TRUSTED, createdBy: 'claude-mac' }), ['BULLPEN-1']],
    ['sensitive', (w) => { w.add('BULLPEN-1', 'bullpen', TRUSTED); judgeWith(w, () => 'sensitive'); }, []],
    ['unclear', (w) => { w.add('BULLPEN-1', 'bullpen', TRUSTED); judgeWith(w, () => 'unclear'); }, []],
    ['check failed', (w) => { w.add('BULLPEN-1', 'bullpen', TRUSTED); judgeWith(w, () => 'failed'); }, []],
    ['check threw', (w) => { w.add('BULLPEN-1', 'bullpen', TRUSTED); w.deps.selfStartCheck = async () => { throw new Error('broken'); }; }, []],
    ['no check wired', (w) => { w.add('BULLPEN-1', 'bullpen', TRUSTED); delete w.deps.selfStartCheck; }, []],
    ['BULLPEN-583: the check says ordinary, a fixed rule does not', (w) => w.add('BULLPEN-1', 'bullpen', { ...TRUSTED, description: 'Run DROP TABLE runs' }), []],
    ['creator not authenticated', (w) => w.add('BULLPEN-1', 'bullpen', { createdBy: 'human', createdByAuthenticated: false }), []],
    ['the self-audit, trusted to file but not to start', (w) => w.add('BULLPEN-1', 'bullpen', { ...TRUSTED, createdBy: 'bullpen-audit' }), []],
    ['BULLPEN-583: an ordinary Workbench ticket', (w) => w.add('BENCH-1', 'bench', TRUSTED), ['BENCH-1']],
    ['BULLPEN-583: a sensitive Workbench ticket', (w) => { w.add('BENCH-1', 'bench', TRUSTED); judgeWith(w, () => 'sensitive'); }, []],
    ['BULLPEN-583: a sensitive Workbench ticket Keg would approve by rule', (w) => { w.add('BENCH-1', 'bench', TRUSTED); w.keg.auto = true; judgeWith(w, () => 'sensitive'); }, []],
    ['another protected project', (w) => w.add('INFRA-1', 'infra', TRUSTED), []],
  ];
  for (const [name, arrange, started] of cases) {
    const w = world();
    judgeWith(w, () => 'ordinary');
    arrange(w);
    await w.beat();
    assert.deepEqual(tickets(w), started, name);
    assert.deepEqual(w.asked(), started.length > 0 ? [] : [...w.tickets.keys()], `${name}: asked`);
    assert.ok(w.dispatched.every((request) => request.selfStart === true && request.autonomous && request.approvedFingerprint !== undefined), `${name}: automatic, so every brake holds it`);
  }
  const stranger = world();
  judgeWith(stranger, () => 'ordinary');
  stranger.add('BULLPEN-1', 'bullpen', { createdBy: 'stranger', createdByAuthenticated: true });
  await stranger.beat();
  assert.deepEqual([tickets(stranger), stranger.asked()], [[], []], 'an unknown creator is refused outright');
});

test('BULLPEN-419: a text edited after the check is checked again, an unchanged one is not', async () => {
  const w = world();
  const checked = judgeWith(w, (ticket) => (ticket.description === 'd' ? 'ordinary' : 'sensitive'));
  w.deps.dispatcher = { dispatch: async () => ({ ok: false, reason: 'release_waiting' }) };
  w.add('BULLPEN-1', 'bullpen', TRUSTED);
  await w.beat();
  await w.beat();
  assert.deepEqual([checked, w.asked()], [['BULLPEN-1'], []]);
  w.edit('BULLPEN-1', { description: 'now something else' });
  await w.beat();
  assert.deepEqual([checked, w.asked()], [['BULLPEN-1', 'BULLPEN-1'], ['BULLPEN-1']]);
});

test('BULLPEN-419: a sensitive ticket is asked about even though an ordinary one starts on the same beat', async () => {
  const w = world();
  judgeWith(w, (ticket) => (ticket.id === 'BULLPEN-1' ? 'sensitive' : 'ordinary'));
  w.add('BULLPEN-1', 'bullpen', { ...TRUSTED, priority: 1 });
  w.add('BULLPEN-2', 'bullpen', TRUSTED);
  w.add('BULLPEN-3', 'bullpen', TRUSTED);
  await w.beat();
  assert.deepEqual([tickets(w), w.asked()], [['BULLPEN-2'], ['BULLPEN-1']]);
});

test('BULLPEN-419: Keg\'s own rule cannot start a sensitive Bullpen ticket: Kevin is told once how to start it; his own tap still starts it', async () => {
  const w = world();
  w.keg.auto = true;
  judgeWith(w, () => 'sensitive');
  w.add('BULLPEN-1', 'bullpen', TRUSTED);
  for (let i = 0; i < 4; i += 1) await w.beat();
  assert.deepEqual([w.asked(), tickets(w)], [['BULLPEN-1'], []]);
  assert.deepEqual(w.notices.map((notice) => [notice.kind, notice.tickets?.[0]?.id]), [['approval_request', 'BULLPEN-1']]);
  assert.match(w.notices[0]?.text ?? '', /type: start BULLPEN-1$/);
  for (const [decidedBy, started] of [[undefined, []], ['kevin', ['BULLPEN-1']]] as const) {
    const start = w.starts[0];
    assert.ok(start);
    if (decidedBy === undefined) delete start.decided_by;
    else start.decided_by = decidedBy;
    await w.beat();
    assert.deepEqual(tickets(w), started, `decided by ${String(decidedBy)}`);
  }
});

test('BULLPEN-419: every sensitive ticket Keg approved by its rule reaches Kevin, also beside others, and again after a run that did not finish it', async () => {
  const w = world();
  w.keg.auto = true;
  judgeWith(w, () => 'sensitive');
  for (const id of ['BULLPEN-1', 'BULLPEN-2', 'BULLPEN-3']) w.add(id, 'bullpen', TRUSTED);
  w.add('BULLPEN-4', 'bullpen', { ...TRUSTED, createdByAuthenticated: false });
  for (let i = 0; i < 6; i += 1) await w.beat();
  const listed = (): string[] => w.notices.at(-1)?.text.match(/(?<=start )BULLPEN-\d+/g) ?? [];
  assert.deepEqual([listed(), w.asked(), w.notices.length], [['BULLPEN-1', 'BULLPEN-2', 'BULLPEN-3'], ['BULLPEN-1', 'BULLPEN-2', 'BULLPEN-3', 'BULLPEN-4'], 3]);
  const later = new Date(Date.now() + 60_000).toISOString();
  w.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES ('r', 'bullpen', 'BULLPEN-2', 0, 'ended', ?, ?, 'interrupted')").run(later, later);
  w.deps.now = () => new Date(Date.now() + 48 * 60 * 60_000);
  await w.beat();
  assert.deepEqual([listed(), w.notices.length], [['BULLPEN-1', 'BULLPEN-2', 'BULLPEN-3'], 4]);
  assert.deepEqual(tickets(w), []);
});

test('BULLPEN-419: an approval that does not say who gave it is not taken for a tap when a hold label is added later', async () => {
  const w = world();
  w.keg.auto = true;
  judgeWith(w, () => 'sensitive');
  w.add('BULLPEN-1', 'bullpen', TRUSTED);
  await w.beat();
  for (const start of w.starts) delete start.decided_by;
  w.edit('BULLPEN-1', { labels: ['security'] });
  await w.beat();
  assert.deepEqual([w.starts.map((start) => start.state), tickets(w)], [['approved'], []]);
});

test('BULLPEN-419: a ticket whose check keeps failing does not keep the next one from being checked and started', async () => {
  const w = world();
  w.keg.auto = true;
  const checked = judgeWith(w, (ticket) => (ticket.id === 'BULLPEN-1' ? 'failed' : 'ordinary'));
  w.add('BULLPEN-1', 'bullpen', { ...TRUSTED, priority: 1 });
  w.add('BULLPEN-2', 'bullpen', TRUSTED);
  await w.beat();
  assert.deepEqual([checked, tickets(w), w.asked()], [['BULLPEN-1'], [], ['BULLPEN-1']]);
  await w.beat();
  assert.deepEqual([checked, tickets(w)], [['BULLPEN-1', 'BULLPEN-2'], ['BULLPEN-2']]);
});

test('BULLPEN-419: a beat checks a few new texts at most, none while usage refuses the start, and stops after a failed check; an unchecked ticket neither starts nor asks', async () => {
  const cases: Array<[string, PacerDecision, 'sensitive' | 'failed', number, string[]]> = [
    ['limit per beat', ALLOW, 'sensitive', MAX_START_CHECKS, ['BULLPEN-1']],
    ['usage refuses', DENY, 'sensitive', 0, []],
    ['a failed check', ALLOW, 'failed', 1, ['BULLPEN-1']],
  ];
  for (const [name, decision, verdict, checks, asked] of cases) {
    const w = world();
    w.deps.pacer = { admit: async () => decision };
    const checked = judgeWith(w, () => verdict);
    for (let i = 1; i <= MAX_START_CHECKS + 2; i += 1) w.add(`BULLPEN-${i}`, 'bullpen', TRUSTED);
    await w.beat();
    assert.deepEqual([checked.length, w.asked(), tickets(w)], [checks, asked, []], name);
  }
});

test('BULLPEN-330: the rule reads Keg\'s list at any text: a denial Bullpen has not read or an unreadable list refuses it, an unanswered request does not', async () => {
  const cases: Array<[string, (w: World) => void, string[]]> = [
    ['nothing at Keg: the rule starts it', () => undefined, ['BULLPEN-1']],
    ['denied at an earlier text, answer not read yet', (w) => w.starts.push({ id: 'old', task_id: 'BULLPEN-1', project_id: 'bullpen', fingerprint: 'earlier-text', state: 'denied' }), []],
    ['denied after an earlier start, answer not read yet', (w) => w.starts.push({ id: 'old', task_id: 'BULLPEN-1', project_id: 'bullpen', fingerprint: ticketFingerprint(w.tickets.get('BULLPEN-1') as WorkbenchTicket), state: 'denied' }), []],
    ['waiting for Kevin, request not recorded', (w) => w.starts.push({ id: 'old', task_id: 'BULLPEN-1', project_id: 'bullpen', fingerprint: ticketFingerprint(w.tickets.get('BULLPEN-1') as WorkbenchTicket), state: 'pending' }), ['BULLPEN-1']],
    ['BULLPEN-715: asked before and still unanswered', (w) => {
      const fingerprint = ticketFingerprint(w.tickets.get('BULLPEN-1') as WorkbenchTicket);
      w.starts.push({ id: 'old', task_id: 'BULLPEN-1', project_id: 'bullpen', fingerprint, state: 'pending' });
      recordTicketStart(w.db, { id: 'old', ticket: 'BULLPEN-1', fingerprint }, new Date());
    }, ['BULLPEN-1']],
    ['Keg list unreadable', (w) => { w.keg.mode = 'down'; }, []],
  ];
  for (const [name, arrange, started] of cases) {
    const w = world();
    judgeWith(w, () => 'ordinary');
    w.add('BULLPEN-1', 'bullpen', TRUSTED);
    arrange(w);
    await w.beat();
    assert.deepEqual(tickets(w), started, name);
    if (w.keg.mode === 'down') assert.ok(errorStages(w.db).includes('ticket_start_list'), name);
  }
});

test('a labelled ticket the heartbeat sees is blocked in Workbench, and never started', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen', { labels: ['human-step'], priority: 0 });
  await w.beat();
  assert.deepEqual(w.blocks.map((block) => block.id), ['BULLPEN-1']);
  assert.deepEqual(w.dispatched, []);
});

function p0Waits(w: World): unknown[][] {
  return w.db.prepare("SELECT ticket, json_extract(payload, '$.reason') AS reason FROM events WHERE kind = 'p0_wait' ORDER BY id").all().map((row) => [row['ticket'], row['reason']]);
}

test('BULLPEN-319: a ticket promoted to P0 starts on the next beat although a running ticket names the same file; without the promotion it waits', async () => {
  for (const [priority, started] of [[0, ['POUR-2']], [2, []]] as const) {
    const w = world();
    w.deps.runLimits = { daytime: 3, sprint: 5 };
    w.add('POUR-1', 'pour', { status: 'in_progress', description: 'src/a.ts' });
    w.add('POUR-2', 'pour', { description: 'src/a.ts' });
    w.active.push({ runId: 'run-1', project: 'overpour', ticket: 'POUR-1', directiveId: 0, status: 'running', startedAt: NOW.toISOString() });
    const detail = (ticket: WorkbenchTicket) => ({ ...ticket, dependsOn: ticket.dependsOn ?? [], createdAt: 1, claimActive: ticket.status === 'in_progress', workType: '', externalSource: false });
    w.deps.workbench = {
      ...w.deps.workbench,
      listReady: async (projectId) => [...w.tickets.values()].filter((ticket) => ticket.projectId === projectId && ticket.status === 'ready').map((ticket) => ({ ...ticket, blockedBy: ticket.dependsOn ?? [] })),
      listTasks: async (projectId) => [...w.tickets.values()].filter((ticket) => ticket.projectId === projectId).map(detail),
      updateTicket: async (id, _version, patch) => {
        w.edit(id, { dependsOn: patch['depends_on'] as string[] });
        return w.tickets.get(id) as WorkbenchTicket;
      },
      comment: async () => undefined,
    };
    w.deps.inferOrdering = createOrderingSweeper({ db: w.db, redactor: w.redactor, projects: PROJECTS, workbench: w.deps.workbench, now: () => NOW });
    await w.beat();
    assert.deepEqual(w.tickets.get('POUR-2')?.dependsOn, ['POUR-1']);
    assert.deepEqual(tickets(w), []);
    w.edit('POUR-2', { priority });
    await w.beat();
    assert.deepEqual(tickets(w), started, `P${priority}`);
    assert.deepEqual(p0Waits(w), [], `P${priority}: nothing waited as a P0`);
  }
});

test('BULLPEN-319: a P0 never passes a hold, approval, prerequisite, cap, usage or run limit, and each wait is recorded once with its reason', async () => {
  const run = (project: string, ticket: string): RunSummary => ({ runId: `run-${ticket}`, project, ticket, directiveId: 0, status: 'running', startedAt: NOW.toISOString() });
  const cases: [string, Partial<WorkbenchTicket>, (w: World) => void, RegExp][] = [
    ['real prerequisite', { blockedBy: ['POUR-50'] }, () => undefined, /^waiting_on_dependencies: POUR-50$/],
    ['hold label', { labels: ['hold'], claimActive: true }, () => undefined, /labelled hold/],
    ["Kevin's hold", {}, (w) => { placeHold(w.db, w.redactor, { ticket: 'POUR-1', until: undefined, reason: 'later', actor: 'kevin', now: NOW }); }, /^held by Kevin/],
    ['usage limit', {}, (w) => { w.deps.pacer = { admit: async () => DENY }; }, /^daytime_reserve$/],
    ['run ceiling of the repo', {}, (w) => { w.active.push(run('overpour', 'POUR-9')); }, /^repo_busy$/],
    ['no deploy token', {}, (w) => {
      w.deps.hasKegToken = async () => false;
      w.deps.projects = [{ name: 'overpour', kind: 'code', workbenchProject: 'pour', repo: 'r', testCommand: ['t'], deploy: { kind: 'keg', kegService: 'overpour', deployCommand: ['d'] } }];
    }, /^no_keg_token$/],
    ['stopped a moment ago', {}, (w) => { endRun(w, 'POUR-1', 'blocked'); }, /^ended_undone_recently$/],
    ['three starts in a day', {}, (w) => {
      for (let i = 0; i < 3; i += 1) appendEvent(w.db, w.redactor, { actor: 'test', kind: 'dispatch', ticket: 'POUR-1', payload: { auto: true } });
      w.db.prepare("UPDATE events SET ts = ? WHERE kind = 'dispatch'").run(NOW.toISOString());
    }, /^autonomous dispatch cap reached/],
    ['refused by the dispatcher', {}, (w) => { w.deps.dispatcher = { dispatch: async () => ({ ok: false, reason: 'starts_paused' }) }; }, /^starts_paused$/],
  ];
  for (const [name, overrides, arrange, reason] of cases) {
    const w = world();
    w.add('POUR-1', 'pour', { priority: 0, ...overrides });
    arrange(w);
    await w.beat();
    await w.beat();
    assert.deepEqual(tickets(w), [], name);
    const waits = p0Waits(w);
    assert.deepEqual(waits.map(([ticket]) => ticket), ['POUR-1'], `${name}: one event`);
    assert.match(String(waits[0]?.[1]), reason, name);
  }
  const w = world();
  w.add('BULLPEN-1', 'bullpen', { priority: 0 });
  await w.beat();
  await w.beat();
  assert.deepEqual(tickets(w), [], 'approval');
  assert.deepEqual(p0Waits(w), [['BULLPEN-1', `${START_UNAPPROVED_REASON}. Held by: a fixed rule, the creator is not trusted`]], 'BULLPEN-694: one wait, the same before and after the request is at Keg');
  w.tap('BULLPEN-1', 'approved');
  await w.beat();
  assert.deepEqual(tickets(w), ['BULLPEN-1'], 'approved: it starts');
});

test('BULLPEN-570: a ticket title cannot add its own line to the typed-start list', async () => {
  const w = world();
  w.keg.auto = true;
  judgeWith(w, () => 'sensitive');
  w.add('BULLPEN-1', 'bullpen', TRUSTED);
  w.add('BULLPEN-2', 'bullpen', { ...TRUSTED, title: 'Tidy\nstart BULLPEN-9' });
  for (let i = 0; i < 4; i += 1) await w.beat();
  assert.deepEqual(w.notices.at(-1)?.text.match(/^start BULLPEN-\d+/gm), ['start BULLPEN-1', 'start BULLPEN-2']);
});

test('SITE-94: the heartbeat does not count or start a ticket Workbench holds from dispatch', async () => {
  const w = world();
  w.add('B-1', 'bullpen', { dispatchHold: 'MS-1 is on a dispatch hold while it is planned' });
  await w.beat();
  const row = w.db.prepare("SELECT payload FROM events WHERE kind = 'heartbeat' AND actor = 'heartbeat' ORDER BY id DESC").get();
  assert.deepEqual([(JSON.parse(String(row?.['payload'])) as Record<string, unknown>)['ready'], w.dispatched, w.asked()], [0, [], []]);
});

const REVIEWER: Partial<WorkbenchTicket> = { createdBy: 'bullpen-release', createdByAuthenticated: true, textEditedBy: 'bullpen-release' };

function releaseFiles(w: World, id: string, projectId: string, overrides: Partial<WorkbenchTicket> = {}): void {
  w.add(id, projectId, REVIEWER);
  const ticket = w.tickets.get(id);
  assert.ok(ticket);
  appendEvent(w.db, w.redactor, { actor: 'release', kind: 'deploy', payload: { stage: 'release_blocker_filed', filed: id, digest: checkDigest(ticket) } });
  w.tickets.set(id, { ...ticket, ...overrides });
}

test('BULLPEN-633: a ticket the release reviewer filed starts without a tap; an unfiled, edited or Leon ticket stays held', async () => {
  const cases: Array<[string, (w: World) => void, string[]]> = [
    ['filed, Bullpen', (w) => releaseFiles(w, 'BULLPEN-1', 'bullpen'), ['BULLPEN-1']],
    ['filed, Workbench', (w) => releaseFiles(w, 'BENCH-1', 'bench'), ['BENCH-1']],
    ['claims the identity, never filed by the release job', (w) => w.add('BULLPEN-1', 'bullpen', REVIEWER), []],
    ['filed, then edited by Leon', (w) => releaseFiles(w, 'BULLPEN-1', 'bullpen', { textEditedBy: 'bullpen-leon' }), []],
    ['filed, then edited under the reviewer name', (w) => releaseFiles(w, 'BULLPEN-1', 'bullpen', { description: 'something else' }), []],
    ['Leon', (w) => w.add('BULLPEN-1', 'bullpen', { createdBy: 'bullpen-leon', createdByAuthenticated: true, textEditedBy: 'bullpen-leon' }), []],
    ['filed, in a project the rule does not cover', (w) => releaseFiles(w, 'INFRA-1', 'infra'), []],
  ];
  for (const [name, arrange, started] of cases) {
    const w = world();
    judgeWith(w, () => 'ordinary');
    arrange(w);
    await w.beat();
    assert.deepEqual(tickets(w), started, name);
    assert.deepEqual(w.asked(), [], `${name}: asked`);
    assert.ok(w.dispatched.every((request) => request.selfStart === true && request.autonomous), name);
  }
});

test('BULLPEN-633: a sensitive release reviewer ticket asks Kevin and starts only on his tap, in Workbench too', async () => {
  for (const [id, projectId] of [['BULLPEN-1', 'bullpen'], ['BENCH-1', 'bench']] as const) {
    const w = world();
    judgeWith(w, () => 'sensitive');
    releaseFiles(w, id, projectId);
    await w.beat();
    assert.deepEqual([tickets(w), w.asked()], [[], [id]], id);
    w.tap(id, 'approved');
    await w.beat();
    assert.deepEqual(tickets(w), [id], id);
    assert.equal(w.dispatched[0]?.selfStart, undefined, id);
  }
});

const RUN_END = NOW.toISOString();
const AFTER_END = NOW.getTime() / 1000 + 60;
const BEFORE_END = NOW.getTime() / 1000 - 60;

function writtenBy(w: World, actor: string, createdAt: number, authenticated = true): void {
  w.deps.authCutover = async () => ({ since: BEFORE_END - 1000 });
  w.deps.workbench = { ...w.deps.workbench, listInformation: async () => [{ actor, createdAt, authenticated }] };
}

function decided(w: World, actor: string, kind: 'ticket_decision' | 'triage_answer', payload: Record<string, unknown>): void {
  appendEvent(w.db, w.redactor, { actor, kind, ticket: 'POUR-1', payload });
}

function blockedOnce(): World {
  const w = world();
  w.add('POUR-1', 'pour', { createdByAuthenticated: true });
  endRun(w, 'POUR-1', 'blocked');
  return w;
}

function queued(w: World): Array<Record<string, unknown>> {
  return queueView(w.db).ready.map((candidate) => ({ ticket: candidate.ticket, notStarted: candidate.notStarted }));
}

test('BULLPEN-714: a ticket whose run ended blocked starts again only when someone else added something after that run', async () => {
  const dependency = { source: 'dependency', dependency: 'POUR-0', result: 'ready' };
  const cases: Array<[string, (w: World) => void, boolean]> = [
    ['nothing changed', () => undefined, false],
    ['the run itself wrote', (w) => { writtenBy(w, 'bullpen-coord-overpour-POUR-1', AFTER_END); }, false],
    ['a Bullpen sweep or Leon wrote', (w) => { writtenBy(w, 'bullpen-leon', AFTER_END); }, false],
    ['a declined question', (w) => { writtenBy(w, 'gatekeeper', AFTER_END); }, false],
    ['a Bullpen sweep requeued it', (w) => { decided(w, 'bullpen', 'ticket_decision', { source: 'deploy_retry', result: 'ready' }); w.edit('POUR-1', {}); }, false],
    ['written before the run ended', (w) => { writtenBy(w, 'claude-mac', BEFORE_END); }, false],
    ['an unsigned write under a trusted name', (w) => { writtenBy(w, 'claude-mac', AFTER_END, false); }, false],
    ['another agent wrote', (w) => { writtenBy(w, 'claude-mac', AFTER_END); }, true],
    ['Kevin answered in Workbench', (w) => { writtenBy(w, 'human', AFTER_END); }, true],
    ['a Telegram answer that states no effect', (w) => { decided(w, 'kevin', 'triage_answer', { result: 'ready' }); }, false],
    ['a typed answer Leon applied', (w) => { decided(w, 'kevin', 'ticket_decision', { source: 'ask_tap', result: 'ready' }); }, false],
    ['the awaited ticket finished', (w) => { decided(w, 'bullpen', 'ticket_decision', dependency); }, true],
    ['Workbench unreadable', (w) => { w.deps.workbench = { ...w.deps.workbench, listInformation: async () => { throw new Error('down'); } }; }, false],
  ];
  for (const [name, happen, starts] of cases) {
    const w = blockedOnce();
    w.db.prepare("UPDATE runs SET ended_at = ?").run(new Date(NOW.getTime() - 1).toISOString());
    happen(w);
    await w.beat();
    assert.deepEqual(tickets(w), starts ? ['POUR-1'] : [], name);
    assert.deepEqual(errorStages(w.db), name === 'Workbench unreadable' ? ['retry_change_check'] : [], name);
  }
});

test('BULLPEN-714: one change starts one run, a second failure waits again, also after a restart, and a hold still holds', async () => {
  const w = blockedOnce();
  writtenBy(w, 'claude-mac', AFTER_END);
  await w.beat();
  assert.deepEqual(tickets(w), ['POUR-1']);
  w.active.length = 0;
  w.edit('POUR-1', { status: 'ready' });
  w.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome) VALUES ('second', 'overpour', 'POUR-1', 0, 'ended', ?, ?, 'blocked')")
    .run(RUN_END, new Date(NOW.getTime() + 120_000).toISOString());
  await w.beat();
  await runHeartbeat({ ...w.deps, redactor: new Redactor() });
  assert.deepEqual(tickets(w), ['POUR-1'], 'the change was already used');
  writtenBy(w, 'claude-mac', NOW.getTime() / 1000 + 180);
  placeHold(w.db, w.redactor, { ticket: 'POUR-1', until: undefined, reason: 'later', actor: 'kevin', now: NOW });
  await w.beat();
  assert.deepEqual(tickets(w), ['POUR-1'], 'a hold still holds');
});

test('BULLPEN-714: a finished dependency wakes a ticket once, not each time the same one is reported', async () => {
  const w = blockedOnce();
  const dependency = { source: 'dependency', dependency: 'POUR-0', result: 'ready' };
  decided(w, 'bullpen', 'ticket_decision', dependency);
  w.db.prepare("UPDATE events SET ts = ? WHERE kind = 'ticket_decision'").run(new Date(NOW.getTime() - 60_000).toISOString());
  decided(w, 'bullpen', 'ticket_decision', dependency);
  await w.beat();
  assert.deepEqual(tickets(w), []);
});

test('BULLPEN-714: the queue and the heartbeat event name why each ticket was not started', async () => {
  const cases: Array<[string, (w: World) => void, RegExp]> = [
    ['ended undone', (w) => { endRun(w, 'POUR-1', 'blocked'); }, /^ended_undone_recently$/],
    ['held', (w) => { placeHold(w.db, w.redactor, { ticket: 'POUR-1', until: undefined, reason: 'private words', actor: 'kevin', now: NOW }); }, /^held by Kevin$/],
    ['capped', (w) => {
      for (let i = 0; i < 3; i += 1) appendEvent(w.db, w.redactor, { actor: 'test', kind: 'dispatch', ticket: 'POUR-1', payload: { auto: true } });
      w.db.prepare("UPDATE events SET ts = ? WHERE kind = 'dispatch'").run(NOW.toISOString());
    }, /^autonomous dispatch cap reached/],
    ['dispatch refusal', (w) => { w.deps.dispatcher = { dispatch: async () => ({ ok: false, reason: 'concurrency' }) }; }, /^dispatch_refused: concurrency$/],
    ['usage limit', (w) => { w.deps.pacer = { admit: async () => DENY }; }, /^daytime_reserve$/],
    ['another ticket goes first', (w) => { w.add('POUR-0', 'pour', { priority: 0 }); }, /^behind_another_ticket_in_this_repo$|^repo_busy$/],
    ['automatic starts off', (w) => { delete w.deps.dispatcher; }, /^auto_start_off$/],
  ];
  for (const [name, arrange, reason] of cases) {
    const w = world();
    w.add('POUR-1', 'pour');
    arrange(w);
    await w.beat();
    const event = listEvents(w.db, 0, 100).filter((each) => each.kind === 'heartbeat').at(-1);
    assert.ok(event);
    const named = (publicEvent(event)?.payload['notStartedTickets'] as Record<string, string>)['overpour:POUR-1'];
    assert.match(String(named), reason, name);
    const entry = queued(w).find((each) => each['ticket'] === 'POUR-1');
    if (entry !== undefined) assert.match(String(entry['notStarted']), reason, name);
  }
  const busy = world();
  busy.add('POUR-1', 'pour');
  busy.active.push({ runId: 'run-9', project: 'overpour', ticket: 'POUR-9', directiveId: 0, status: 'running', startedAt: RUN_END });
  await busy.beat();
  assert.deepEqual((listEvents(busy.db, 0, 100).find((each) => each.kind === 'heartbeat')?.payload['skippedProjects']), { overpour: 'repo_busy' });
  const hidden = publicEvent({ id: 1, ts: '', actor: 'heartbeat', kind: 'heartbeat', payload: { notStartedTickets: { 'proto-x:P-1': 'held', 'overpour:P-2': 'held' }, skippedProjects: { 'proto-x': 'repo_busy', overpour: 'repo_busy' } } });
  assert.deepEqual(hidden?.payload, { notStartedTickets: { 'overpour:P-2': 'held' }, skippedProjects: { overpour: 'repo_busy' } });
});

test('BULLPEN-714: a Telegram tap starts the ticket again only when the tapped option goes ahead', async () => {
  const cases: Array<[string, string | undefined, boolean]> = [
    ['goes ahead', 'proceed', true],
    ['refuses', 'refuse', false],
    ['states no effect', undefined, false],
  ];
  for (const [name, effect, starts] of cases) {
    const w = blockedOnce();
    w.db.prepare('UPDATE runs SET ended_at = ?').run(new Date(NOW.getTime() - 1).toISOString());
    const listed = createWorkbenchAskClient({
      baseUrl: 'http://wb.test', agent: 'bullpen',
      fetch: async () => json(200, { items: [{ id: 'BR-1', body: { version: 1, question: true, task_id: 'POUR-1', what: 'w', why: 'y', recommendation: 'Go', options: [{ label: 'Go', ...(effect === undefined ? {} : { effect }) }] } }] }),
    });
    const asks = { ...listed, answerQuestion: async () => 'approved' as const, reportQuestionShown: async () => undefined };
    await postOpenAsks({ db: w.db, redactor: w.redactor, ownerTelegramId: 42, asks, notifier: { notify: async () => 'sent', editByRef: async () => [] }, now: () => NOW });
    await w.beat();
    assert.deepEqual(tickets(w), [], name);
    await approveTapReply({ db: w.db, redactor: w.redactor, asks, ownerTelegramId: 42 }, 'brq:BR-1:1:0');
    await w.beat();
    assert.deepEqual(tickets(w), starts ? ['POUR-1'] : [], name);
  }
});

test('BULLPEN-714: a protected ticket edited after a failed run is asked about again at once, and the reason is a short code', async () => {
  const w = world();
  w.add('BULLPEN-1', 'bullpen', { createdByAuthenticated: true });
  await w.beat();
  assert.equal(queueView(w.db).ready[0]?.notStarted, 'start_not_approved');
  endRun(w, 'BULLPEN-1', 'blocked');
  w.db.prepare('UPDATE runs SET ended_at = ?').run(new Date(NOW.getTime() - 1).toISOString());
  w.edit('BULLPEN-1', { description: 'now with the missing detail' });
  await w.beat();
  assert.deepEqual(w.asked(), ['BULLPEN-1'], 'unchanged by anyone trusted: still waiting');
  writtenBy(w, 'claude-mac', AFTER_END);
  await w.beat();
  assert.deepEqual(w.asked(), ['BULLPEN-1', 'BULLPEN-1']);
});

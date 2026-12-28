import { HELD_PROJECT_REASON } from '../dispatch-authority.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import type { AuthCutover } from '../creator-auth.js';
import type { RunSummary } from '../coordinator/supervisor.js';
import { createDirective, linkTicket, seedDirectiveZero, setDirectiveActive } from '../directives.js';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { placeHold } from '../holds.js';
import { Redactor } from '../store/redact.js';
import type { PacerDecision, PacerDenial } from '../usage/pacer.js';
import { HUMAN_ONLY_REASON, NO_BULLPEN_REASON, WORKBENCH_HOLD_REASON } from '../dispatch-authority.js';
import { EXTERNAL_UNAPPROVED_REASON, ticketFingerprint } from '../triage/approval.js';
import { TRIAGE_EVERY_TICKET_SINCE } from '../triage/select.js';
import { writeLiveOverride } from '../store/live-overrides.js';
import { readyCandidates, refuseHandoff } from './auto-dispatch.js';
import { verdictDigest } from './self-start-rule.js';
import type { HandoffCheckDeps } from './auto-dispatch.js';
import type { ReadyCandidate } from './auto-dispatch.js';

const NOW = new Date();
const PROJECTS: ProjectConfig[] = [
  { name: 'overpour', kind: 'code', workbenchProject: 'pour', repo: 'r', testCommand: ['t'], deploy: { kind: 'keg', kegService: 'overpour', deployCommand: ['d'] }, healthUrl: 'https://example.invalid/' },
  { name: 'vivisualizer', kind: 'code', workbenchProject: 'vivi', repo: 'r', testCommand: ['t'], deploy: { kind: 'keg', kegService: 'vivisualizer', deployCommand: ['d'] }, healthUrl: 'https://example.invalid/' },
];
const ALLOW: PacerDecision = { allow: true, band: 'overnight' };

function ticket(id: string, projectId: string, priority: number): WorkbenchTicket {
  return { id, projectId, title: `title ${id}`, description: '', acceptance: '', status: 'ready', version: 1, labels: [], priority, createdBy: 'human' };
}

interface Setup {
  db: DatabaseSync;
  redactor: Redactor;
  admitted: number[];
  run(options?: { writeBlocks?: boolean; missing?: string[]; ready?: Record<string, WorkbenchTicket[]>; open?: Record<string, WorkbenchTicket[]>; active?: RunSummary[]; decision?: (priority: number) => PacerDecision; only?: string[]; projects?: ProjectConfig[]; cutover?: AuthCutover; paused?: string[]; githubAuthFailedAt?: Date; githubAuthSecret?: string; apiCreditReady?: boolean; now?: Date }): Promise<ReadyCandidate[]>;
}

function setup(patches: Array<{ id: string; patch: Record<string, unknown> }> = [], failWrites = false): Setup {
  const db = openDatabase(':memory:');
  seedDirectiveZero(db);
  const redactor = new Redactor();
  const admitted: number[] = [];
  return {
    db,
    redactor,
    admitted,
    run: async (options = {}) => {
      const ready = options.ready ?? { pour: [ticket('P-1', 'pour', 2)] };
      const workbench: WorkbenchClient = {
        listBlocked: async () => [],
        listReady: async (projectId) => ready[projectId] ?? [],
        getTicket: async () => { throw new Error('not used'); },
        createTicket: async () => { throw new Error('not used'); },
        updateTicket: async (id, _version, patch) => {
          patches.push({ id, patch });
          if (failWrites) throw new Error('write refused');
          return ticket(id, 'pour', 2);
        },
        claim: async () => { throw new Error('not used'); },
        heartbeat: async () => { throw new Error('not used'); },
        release: async () => { throw new Error('not used'); },
        comment: async () => { throw new Error('not used'); },
        createDocument: async () => { throw new Error('not used'); },
        submitDocument: async () => { throw new Error('not used'); },
        listProjects: async () => (options.paused ?? []).map((id) => ({ id, name: id, status: 'paused' as const })),
        listTasks: async (projectId) => {
          const open = options.open?.[projectId];
          if (open === undefined) throw new Error('listing failed');
          return open.map((task) => ({ ...task, createdAt: 0, claimActive: task.claimActive === true, workType: '', dependsOn: [], externalSource: false }));
        },
        listComments: async () => { throw new Error('not used'); },
        getTicketState: async () => { throw new Error('not used'); },
      };
      if (options.githubAuthFailedAt !== undefined) {
        const at = options.githubAuthFailedAt;
        db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, directive, payload) VALUES (?, 'bullpen', 'warn', NULL, NULL, NULL, ?)").run(at.toISOString(), JSON.stringify({ stage: 'github_auth', ...(options.githubAuthSecret === undefined ? {} : { secret: options.githubAuthSecret }) }));
      }
      const decision = options.decision ?? (() => ALLOW);
      return readyCandidates({
        db,
        redactor,
        ...(options.writeBlocks === true ? { writeBlocks: true } : {}),
        projects: options.projects ?? PROJECTS,
        workbench,
        supervisor: { activeRuns: () => options.active ?? [], apiCreditReady: async () => options.apiCreditReady ?? false },
        pacer: { admit: async (input) => { admitted.push(input.priority); return decision(input.priority); } },
        hasKegToken: async (service) => !(options.missing ?? []).includes(service),
        now: () => options.now ?? NOW,
        selfTrustedCreators: [],
        runLimits: { daytime: 1, sprint: 1 },
        authCutover: async () => options.cutover ?? {},
        ticketStarts: { status: async () => 'approved', ask: async () => undefined, applyAnswers: async () => undefined, deniedOrWaitingAtKeg: async () => false, askForTypedStarts: async () => undefined },
      }, options.only);
    },
  };
}

function recordAutoDispatches(s: Setup, ticketId: string, count: number): void {
  for (let i = 0; i < count; i += 1) {
    appendEvent(s.db, s.redactor, { actor: 'supervisor', kind: 'dispatch', project: 'overpour', ticket: ticketId, directive: 0, payload: { auto: true } });
  }
}

test('Ready ticket offered under #0', async () => {
  const s = setup();
  const [candidate] = await s.run();
  assert.deepEqual(candidate, { project: 'overpour', ticket: 'P-1', title: 'title P-1', priority: 2, version: 1, directiveId: 0, verdict: 'admissible' });
});

const SELF_PROJECTS: ProjectConfig[] = [
  { name: 'bullpen', kind: 'code', workbenchProject: 'bullpen', repo: 'r', testCommand: ['t'], deploy: { kind: 'none' } },
];
const SELF_REFUSAL = 'self-improvement tickets need a ticket created by Kevin or the self-audit';

test('Bullpen ticket from an untrusted creator is refused, from a trusted one offered', async () => {
  const s = setup();
  const untrusted = { ...ticket('B-1', 'bullpen', 2), createdBy: 'bullpen-leon' };
  const audit = { ...ticket('B-2', 'bullpen', 2), createdBy: 'bullpen-audit' };
  const candidates = await s.run({ projects: SELF_PROJECTS, ready: { bullpen: [untrusted, audit] } });
  assert.deepEqual(candidates.map((c) => [c.ticket, c.verdict, c.reason]), [['B-1', 'refused', SELF_REFUSAL], ['B-2', 'admissible', undefined]]);
});

test('BENCH-85: after the cutover a Bullpen ticket counts only when its creator was authenticated or it is older', async () => {
  const s = setup();
  const reason = 'self-improvement tickets created after Workbench\'s auth cutover need a creator Workbench authenticated';
  const ready = {
    bullpen: [
      { ...ticket('B-1', 'bullpen', 2), createdBy: 'human', createdByAuthenticated: false, createdAt: 2000 },
      { ...ticket('B-2', 'bullpen', 2), createdBy: 'human' },
      { ...ticket('B-3', 'bullpen', 2), createdBy: 'human', createdByAuthenticated: true, createdAt: 2000 },
      { ...ticket('B-4', 'bullpen', 2), createdBy: 'claude-mac', createdAt: 999 },
      { ...ticket('B-5', 'bullpen', 2), createdBy: 'bullpen-leon', createdByAuthenticated: true, createdAt: 10 },
      { ...ticket('B-6', 'bullpen', 2), createdBy: 'bullpen-release', createdByAuthenticated: true, createdAt: 2000 },
    ],
  };
  const after = await s.run({ projects: SELF_PROJECTS, ready, cutover: { since: 1000 } });
  assert.deepEqual(after.map((c) => [c.ticket, c.verdict, c.reason]), [
    ['B-1', 'refused', reason], ['B-2', 'refused', reason], ['B-3', 'admissible', undefined], ['B-4', 'admissible', undefined], ['B-5', 'refused', SELF_REFUSAL], ['B-6', 'refused', SELF_REFUSAL],
  ]);
  const off = await setup().run({ projects: SELF_PROJECTS, ready, cutover: {} });
  assert.deepEqual(off.map((c) => [c.ticket, c.verdict]), [['B-1', 'admissible'], ['B-2', 'admissible'], ['B-3', 'admissible'], ['B-4', 'admissible'], ['B-5', 'refused'], ['B-6', 'refused']]);
});

test('a failed block write is logged, the labelled ticket stays refused, and the next ticket still dispatches', async () => {
  const labelled = { ...ticket('P-2', 'pour', 2), labels: ['human-only'] };
  const logged: string[] = [];
  const original = console.error;
  console.error = (message: unknown) => { logged.push(String(message)); };
  try {
    const candidates = await setup([], true).run({ writeBlocks: true, ready: { pour: [labelled, ticket('P-3', 'pour', 2)] } });
    assert.deepEqual(candidates.map((c) => [c.ticket, c.verdict]), [['P-2', 'refused'], ['P-3', 'admissible']]);
  } finally {
    console.error = original;
  }
  assert.equal(logged.length, 1);
  assert.match(logged[0] ?? '', /could not show P-2 as blocked/);
});

test('BULLPEN-425: a block write that keeps failing is retried with backoff and logged once per ticket version', async (t) => {
  const logged: string[] = [];
  t.mock.method(console, 'error', (message: unknown) => { logged.push(String(message)); });
  const attempts: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const s = setup(attempts, true);
  const beat = async (minutes: number, version = 1): Promise<void> => {
    const labelled = { ...ticket('P-2', 'pour', 2), labels: ['human-only'], version };
    const [candidate] = await s.run({ writeBlocks: true, ready: { pour: [labelled] }, now: new Date(NOW.getTime() + minutes * 60_000) });
    assert.equal(candidate?.verdict, 'refused');
  };
  const cases: Array<[minutes: number, version: number, attempts: number, logged: number]> = [
    [0, 1, 1, 1], [5, 1, 1, 1], [15, 1, 2, 1], [30, 1, 2, 1], [45, 1, 3, 1], [46, 2, 4, 2],
  ];
  for (const [minutes, version, attempted, lines] of cases) {
    await beat(minutes, version);
    assert.deepEqual([attempts.length, logged.length], [attempted, lines], `after ${minutes} minutes`);
  }
  assert.match(logged[0] ?? '', /could not show P-2 as blocked on .*version 1, Error: write refused/);
});

test('a labelled ticket with an active claim is refused with no block written', async () => {
  const patches: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const claimed = { ...ticket('P-2', 'pour', 2), labels: ['human-only'], claimActive: true };
  const candidates = await setup(patches).run({ writeBlocks: true, ready: { pour: [claimed] } });
  assert.deepEqual(candidates.map((c) => [c.ticket, c.verdict]), [['P-2', 'refused']]);
  assert.deepEqual(patches, []);
});

test('a labelled ticket in a protected project is refused with no new block written', async () => {
  const patches: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const protectedProjects: ProjectConfig[] = [{ name: 'workbench', kind: 'code', workbenchProject: 'bench', repo: 'r', testCommand: ['t'], deploy: { kind: 'none' } }];
  const labelled = { ...ticket('BENCH-5', 'bench', 2), labels: ['human-only'], createdBy: 'human', createdByAuthenticated: true };
  const candidates = await setup(patches).run({ writeBlocks: true, projects: protectedProjects, ready: { bench: [labelled] } });
  assert.deepEqual(candidates.map((c) => [c.ticket, c.verdict]), [['BENCH-5', 'refused']]);
  assert.deepEqual(patches, []);
});

test('a human-only label refuses the Ready ticket, blocks it on hold_cleared when the heartbeat writes blocks, and starts no run', async () => {
  const patches: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const labelled = { ...ticket('P-2', 'pour', 2), labels: ['Human-Only'] };
  const candidates = await setup(patches).run({ writeBlocks: true, ready: { pour: [labelled] } });
  assert.deepEqual(candidates.map((c) => [c.ticket, c.verdict]), [['P-2', 'refused']]);
  assert.deepEqual(patches.map((w) => w.id), ['P-2']);
  const blocker = patches[0]?.patch['blocker'] as { resolution: { owner: string; condition: unknown } } | undefined;
  assert.equal(patches[0]?.patch['status'], 'blocked');
  assert.equal(blocker?.resolution.owner, 'agent');
  assert.deepEqual(blocker?.resolution.condition, { kind: 'hold_cleared', label: 'Human-Only' });
});

test('BULLPEN-65: a BENCH ticket from an untrusted or unauthenticated creator is refused for dispatch', async () => {
  const projects: ProjectConfig[] = [{ name: 'workbench', kind: 'code', workbenchProject: 'bench', repo: 'r', testCommand: ['t'], deploy: { kind: 'none' } }];
  const untrusted = 'tickets in protected project workbench need a ticket created by Kevin or the self-audit';
  const unauthenticated = 'tickets in protected project workbench created after Workbench\'s auth cutover need a creator Workbench authenticated';
  const ready = {
    bench: [
      { ...ticket('BENCH-1', 'bench', 2), createdBy: 'bullpen-leon', createdByAuthenticated: true, createdAt: 2000 },
      { ...ticket('BENCH-2', 'bench', 2), createdBy: 'human', createdByAuthenticated: false, createdAt: 2000 },
      { ...ticket('BENCH-3', 'bench', 2), createdBy: 'human', createdByAuthenticated: true, createdAt: 2000 },
    ],
  };
  const candidates = await setup().run({ projects, ready, cutover: { since: 1000 } });
  assert.deepEqual(candidates.map((c) => [c.ticket, c.verdict, c.reason]), [
    ['BENCH-1', 'refused', untrusted], ['BENCH-2', 'refused', unauthenticated], ['BENCH-3', 'admissible', undefined],
  ]);
});

test('linked directive preferred over #0', async () => {
  const s = setup();
  const rule = createDirective(s.db, s.redactor, 'standing', 'Keep deps current');
  linkTicket(s.db, 'P-1', rule.id);
  const [candidate] = await s.run();
  assert.equal(candidate?.directiveId, rule.id);
  assert.equal(candidate?.verdict, 'admissible');
});

test('revoked #0 → refused verdict', async () => {
  const s = setup();
  setDirectiveActive(s.db, 0, false);
  const [candidate] = await s.run();
  assert.equal(candidate?.verdict, 'refused');
  assert.equal(candidate?.reason, 'inactive_directive');
  assert.equal(s.admitted.length, 0);
});

test('pacer refusal is listed as refused with its reason; BULLPEN-159: a usage refusal is admissible when the API credit is ready', async () => {
  const cases: [PacerDenial, boolean, string | undefined][] = [
    ['daytime_reserve', false, 'daytime_reserve'],
    ['daytime_reserve', true, undefined],
    ['weekly_reserve', true, undefined],
    ['usage_paused', true, undefined],
    ['concurrency', true, 'concurrency'],
    ['stale_usage', true, 'stale_usage'],
  ];
  for (const [reason, apiCreditReady, expected] of cases) {
    const s = setup();
    const [candidate] = await s.run({ apiCreditReady, decision: () => ({ allow: false, band: 'daytime', reason, retryAt: undefined }) });
    const label = `${reason} apiCreditReady=${apiCreditReady}`;
    assert.equal(candidate?.verdict, expected === undefined ? 'admissible' : 'refused', label);
    assert.equal(candidate?.reason, expected, label);
  }
});

test('4th autonomous attempt in 24h → capped', async () => {
  const s = setup();
  recordAutoDispatches(s, 'P-1', 2);
  assert.equal((await s.run())[0]?.verdict, 'admissible');
  recordAutoDispatches(s, 'P-1', 1);
  const [candidate] = await s.run();
  assert.equal(candidate?.verdict, 'capped');
  assert.match(candidate?.reason ?? '', /cap/);
});

test('busy project skipped', async () => {
  const s = setup();
  const active: RunSummary[] = [{ runId: 'r1', project: 'overpour', ticket: 'X-1', directiveId: 0, status: 'running', server: 'jonas', startedAt: NOW.toISOString() }];
  const ready = { pour: [ticket('P-1', 'pour', 2)], vivi: [ticket('V-1', 'vivi', 2)] };
  const candidates = await s.run({ ready, active });
  assert.deepEqual(candidates.map((c) => c.ticket), ['V-1']);
});

test('P0 listed before older P2, and the pacer is asked once per priority', async () => {
  const s = setup();
  const ready = { pour: [ticket('P-OLD', 'pour', 2), ticket('P-2', 'pour', 2), ticket('P-URGENT', 'pour', 0)] };
  const candidates = await s.run({ ready });
  assert.deepEqual(candidates.map((c) => c.ticket), ['P-URGENT', 'P-OLD', 'P-2']);
  assert.deepEqual(s.admitted, [0, 2]);
});

test('BULLPEN-532: a higher score goes first within a priority level, across projects, and unscored tickets keep their order after it', async () => {
  const s = setup();
  const ready = {
    pour: [ticket('P-PLAIN', 'pour', 2), { ...ticket('P-LOW', 'pour', 2), score: 0.2 }, ticket('P-URGENT', 'pour', 1)],
    vivi: [ticket('V-PLAIN', 'vivi', 2), { ...ticket('V-HIGH', 'vivi', 2), score: 1.5 }],
  };
  const candidates = await s.run({ ready });
  assert.deepEqual(candidates.map((c) => c.ticket), ['P-URGENT', 'V-HIGH', 'P-LOW', 'P-PLAIN', 'V-PLAIN']);
});

test('only limits the projects listed', async () => {
  const s = setup();
  const ready = { pour: [ticket('P-1', 'pour', 2)], vivi: [ticket('V-1', 'vivi', 2)] };
  assert.deepEqual((await s.run({ ready, only: ['vivisualizer'] })).map((c) => c.ticket), ['V-1']);
});

test('a project without a Keg token is skipped before Workbench and the pacer', async () => {
  const s = setup();
  const both = { pour: [ticket('P-1', 'pour', 2)], vivi: [ticket('V-1', 'vivi', 1)] };
  const candidates = await s.run({ ready: both, missing: ['vivisualizer'] });
  assert.deepEqual(candidates.map((candidate) => candidate.ticket), ['P-1']);
  assert.deepEqual(s.admitted, [2]);
  const none = await s.run({ ready: both, missing: ['overpour', 'vivisualizer'] });
  assert.deepEqual(none, []);
});

test('push and none projects are offered even when no Keg token exists', async () => {
  const s = setup();
  const projects: ProjectConfig[] = [
    { name: 'site', kind: 'code', workbenchProject: 'site', repo: 'r', testCommand: ['t'], deploy: { kind: 'push' } },
    { name: 'lib', kind: 'code', workbenchProject: 'lib', repo: 'r', testCommand: ['t'], deploy: { kind: 'none' } },
  ];
  const candidates = await s.run({ projects, ready: { site: [ticket('S-1', 'site', 2)], lib: [ticket('L-1', 'lib', 2)] }, missing: ['site', 'lib'] });
  assert.deepEqual(candidates.map((candidate) => candidate.project).sort(), ['lib', 'site']);
});

test('a held Ready ticket is refused with the hold reason, before the pacer; an expired hold is ignored', async () => {
  const s = setup();
  placeHold(s.db, s.redactor, { ticket: 'P-1', reason: 'hold on the kickoff', actor: 'kevin', until: undefined, now: NOW });
  const [held] = await s.run();
  assert.deepEqual(held, { project: 'overpour', ticket: 'P-1', title: 'title P-1', priority: 2, version: 1, directiveId: undefined, verdict: 'refused', reason: 'held by Kevin: hold on the kickoff' });
  assert.equal(s.admitted.length, 0);
  placeHold(s.db, s.redactor, { ticket: 'P-1', reason: 'until now', actor: 'kevin', until: NOW, now: NOW });
  assert.equal((await s.run())[0]?.verdict, 'admissible');
});

test('BULLPEN-232: a new Ready ticket waits for triage before it is started, at most an hour; the backlog never waits', async () => {
  const since = TRIAGE_EVERY_TICKET_SINCE;
  const cases: Array<[number, number, boolean, Partial<WorkbenchTicket>, string | undefined, string]> = [
    [since + 60, since + 120, false, {}, 'awaiting_triage', 'new and not triaged yet: waits, before the pacer'],
    [since + 60, since + 120, true, {}, undefined, 'triaged: offered'],
    [since + 60, since + 60 + 3600, false, {}, undefined, 'an hour without triage: offered anyway'],
    [since - 1, since + 120, false, {}, undefined, 'backlog: never waits'],
    [since + 60, since + 120, false, { priority: 0 }, undefined, 'BULLPEN-282: a P0 starts without the triage wait'],
    [since + 60, since + 120, false, { acceptance: 'It works.', complexity: 3 }, undefined, 'BULLPEN-282: already classified (acceptance and complexity): no wait for Tess'],
    [since + 60, since + 120, false, { acceptance: 'It works.' }, 'awaiting_triage', 'BULLPEN-282: acceptance alone leaves complexity for Tess: waits'],
    [since + 60, since + 120, false, { complexity: 3 }, 'awaiting_triage', 'BULLPEN-282: complexity alone leaves acceptance for Tess: waits'],
  ];
  for (const [createdAt, nowSeconds, triaged, fields, reason, label] of cases) {
    const s = setup();
    if (triaged) appendEvent(s.db, s.redactor, { actor: 'triage', kind: 'triage', project: 'pour', ticket: 'P-1', payload: { action: 'ready' } });
    const [candidate] = await s.run({ ready: { pour: [{ ...ticket('P-1', 'pour', 2), createdAt, ...fields }] }, now: new Date(nowSeconds * 1000) });
    assert.deepEqual([candidate?.verdict, candidate?.reason, s.admitted.length], reason === undefined ? ['admissible', undefined, 1] : ['refused', reason, 0], label);
  }
});

test('BULLPEN-156: a Ready ticket Workbench would refuse to claim is refused before the pacer with the reason; a finished subticket does not hold its parent', async () => {
  const parent = ticket('P-9', 'pour', 1);
  const child = (id: string, status: string): WorkbenchTicket => ({ ...ticket(id, 'pour', 2), status, parentId: 'P-9' });
  const cases: [string, { ready: WorkbenchTicket[]; open?: WorkbenchTicket[]; inferred?: string }, string | undefined][] = [
    ['blocked_by', { ready: [{ ...parent, blockedBy: ['P-35'] }] }, 'waiting_on_dependencies: P-35'],
    ['BULLPEN-318: an inferred dependency is marked', { ready: [{ ...parent, blockedBy: ['P-35', 'P-36'] }], inferred: 'P-36' }, 'waiting_on_dependencies: P-35, P-36 (inferred)'],
    ['BULLPEN-164: dependencies_resolved false on an ordinary Ready ticket is not a blocker', { ready: [{ ...parent, dependsOn: ['P-3'] }] }, undefined],
    ['open subticket and grandchild outside Ready', { ready: [parent], open: [parent, child('P-10', 'in_progress'), child('P-11', 'done'), { ...ticket('P-13', 'pour', 2), parentId: 'P-10' }] }, 'waiting_on_subtickets: P-10, P-13'],
    ['open subticket in Ready, listing failed', { ready: [parent, child('P-10', 'ready')] }, 'waiting_on_subtickets: P-10'],
    ['active claim', { ready: [{ ...parent, claimActive: true }] }, 'claimed_by_another_agent'],
    ['subtickets all finished', { ready: [parent], open: [parent, child('P-11', 'done'), child('P-12', 'cancelled')] }, undefined],
  ];
  for (const [name, world, reason] of cases) {
    const s = setup();
    if (world.inferred !== undefined) s.db.prepare("INSERT INTO inferred_edges VALUES ('P-9', ?, 'pour', 'reason', 'now')").run(world.inferred);
    const candidate = (await s.run({ ready: { pour: world.ready }, ...(world.open === undefined ? {} : { open: { pour: world.open } }) })).find((each) => each.ticket === 'P-9');
    assert.deepEqual([candidate?.verdict, candidate?.reason, s.admitted.includes(1)], reason === undefined ? ['admissible', undefined, true] : ['refused', reason, false], name);
  }
});

test('BULLPEN-156: after a failed claim the ticket is not offered again until its version changes, a later claim succeeds, or 6 h pass', async () => {
  const failedAt = (s: Setup, runId: string, ts: Date, version: number, outcome: string): void => {
    s.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, outcome) VALUES (?, 'overpour', 'P-1', 0, 'ended', ?, ?)").run(runId, ts.toISOString(), outcome);
    s.db.prepare("INSERT INTO events (ts, actor, kind, project, ticket, directive, payload) VALUES (?, 'supervisor', 'dispatch', 'overpour', 'P-1', 0, ?)").run(ts.toISOString(), JSON.stringify({ runId, auto: true, version }));
  };
  const verdictAt = async (s: Setup, version: number): Promise<[string | undefined, string | undefined]> => {
    const [candidate] = await s.run({ ready: { pour: [{ ...ticket('P-1', 'pour', 2), version }] } });
    return [candidate?.verdict, candidate?.reason];
  };
  const s = setup();
  failedAt(s, 'run-1', NOW, 4, 'claim_failed');
  assert.deepEqual(await verdictAt(s, 4), ['refused', 'claim_failed_unchanged: Workbench refused the last claim and the ticket has not changed since (version 4)']);
  assert.deepEqual(await verdictAt(s, 5), ['admissible', undefined], 'a new version is tried again');
  failedAt(s, 'run-2', NOW, 5, 'done');
  assert.deepEqual(await verdictAt(s, 4), ['admissible', undefined], 'only the latest dispatch counts');
  const old = setup();
  failedAt(old, 'run-1', new Date(NOW.getTime() - 6 * 60 * 60 * 1000 - 1000), 4, 'claim_failed');
  assert.deepEqual(await verdictAt(old, 4), ['admissible', undefined], 'a failure older than 6 h no longer holds the ticket');
});

test('BULLPEN-544: a Ready no-bullpen ticket is refused and never written as blocked', async () => {
  const patches: unknown[] = [];
  const candidates = await setup(patches as Parameters<typeof setup>[0]).run({ writeBlocks: true, ready: { pour: [{ ...ticket('P-1', 'pour', 0), labels: ['No-Bullpen'] }] } });
  assert.equal(candidates[0]?.verdict, 'refused');
  assert.equal(candidates[0]?.reason, NO_BULLPEN_REASON);
  assert.deepEqual(patches, []);
});

test('BULLPEN-60: a Ready ticket labelled human-step or human-only, in any project, is refused before the pacer and never admissible', async () => {
  const s = setup();
  const candidates = await s.run({
    ready: {
      pour: [{ ...ticket('P-1', 'pour', 0), labels: ['human-step'] }, { ...ticket('P-2', 'pour', 2), labels: ['infra', 'other'] }, { ...ticket('P-3', 'pour', 0), labels: [' Handoff:Foreground '] }],
      vivi: [{ ...ticket('V-1', 'vivi', 1), labels: ['Human-Only'] }],
    },
  });
  const byTicket = new Map(candidates.map((candidate) => [candidate.ticket, candidate]));
  for (const id of ['P-1', 'V-1']) {
    assert.equal(byTicket.get(id)?.verdict, 'refused', id);
    assert.equal(byTicket.get(id)?.reason, HUMAN_ONLY_REASON, id);
    assert.equal(byTicket.get(id)?.directiveId, undefined, id);
  }
  assert.equal(byTicket.get('P-3')?.verdict, 'refused', 'BULLPEN-176');
  assert.match(byTicket.get('P-3')?.reason ?? '', /label handoff:foreground/, 'BULLPEN-176');
  assert.equal(byTicket.get('P-2')?.verdict, 'admissible', 'other labels are unaffected');
  assert.deepEqual(s.admitted, [2]);
});

test('BULLPEN-282: a Ready ticket labelled hold or on-hold, in any project and even P0, is refused before the pacer and never admissible', async () => {
  const s = setup();
  const candidates = await s.run({ ready: { pour: [{ ...ticket('P-1', 'pour', 0), labels: ['hold'] }, ticket('P-2', 'pour', 2)], vivi: [{ ...ticket('V-1', 'vivi', 1), labels: [' On-Hold '] }] } });
  const byTicket = new Map(candidates.map((candidate) => [candidate.ticket, candidate]));
  for (const id of ['P-1', 'V-1']) assert.deepEqual([byTicket.get(id)?.verdict, byTicket.get(id)?.reason], ['refused', WORKBENCH_HOLD_REASON], id);
  assert.equal(byTicket.get('P-2')?.verdict, 'admissible');
  assert.deepEqual(s.admitted, [2]);
});

test('a docs project\'s tickets are offered and paced as P3: after code P0-P2 work, tied with code P3 tickets by the usual order', async () => {
  const s = setup();
  const projects: ProjectConfig[] = [
    { name: 'notes', kind: 'docs', workbenchProject: 'notes', repo: 'r', testCommand: [], deploy: { kind: 'none' } },
    { name: 'lib', kind: 'code', workbenchProject: 'lib', repo: 'r', testCommand: ['t'], deploy: { kind: 'none' } },
  ];
  const candidates = await s.run({ projects, ready: { notes: [ticket('N-1', 'notes', 0)], lib: [ticket('L-1', 'lib', 3), ticket('L-2', 'lib', 2)] } });
  assert.deepEqual(candidates.map((candidate) => [candidate.ticket, candidate.priority]), [['L-2', 2], ['N-1', 3], ['L-1', 3]]);
  assert.deepEqual(s.admitted, [3, 2], 'the docs P0 is admitted as P3');
});

test('BULLPEN-203: a Ready ticket a run cannot do is refused before the pacer with its route; the next ticket is still offered', async () => {
  const s = setup();
  const notes: ProjectConfig = { name: 'notes', kind: 'docs', workbenchProject: 'notes', repo: 'r', testCommand: [], deploy: { kind: 'none' } };
  const code = { ...ticket('N-1', 'notes', 2), description: 'Write a script that rebuilds the index.' };
  const docs = { ...ticket('N-2', 'notes', 2), description: 'Document how the index is rebuilt.' };
  const [refused, offered] = await s.run({ projects: [notes], ready: { notes: [code, docs] } });
  assert.equal(refused?.verdict, 'refused');
  assert.match(refused?.reason ?? '', /^capability_mismatch: code_in_docs_project .*Let runs there change code/);
  assert.equal(offered?.verdict, 'admissible');
  assert.deepEqual(s.admitted, [3], 'only the docs ticket reached the pacer');
});

function recordTap(s: Setup, ticketId: string, payload: Record<string, unknown>, actor = 'kevin'): void {
  appendEvent(s.db, s.redactor, { actor, kind: 'triage_answer', ticket: ticketId, payload });
}

async function verdictOf(s: Setup, candidate: WorkbenchTicket): Promise<[string | undefined, string | undefined]> {
  const [first] = await s.run({ ready: { pour: [candidate] } });
  return [first?.verdict, first?.reason];
}

const UNAPPROVED = ['refused', EXTERNAL_UNAPPROVED_REASON];

test('BULLPEN-69: a Ready ticket from outside is refused until Kevin approved it; the next ticket is still offered', async () => {
  const s = setup();
  const external = { ...ticket('P-1', 'pour', 0), externalSource: true };
  const untrusted = { ...ticket('P-2', 'pour', 1), createdBy: 'bullpen-coord-overpour-P-9' };
  const candidates = await s.run({ ready: { pour: [external, untrusted, ticket('P-3', 'pour', 2)] } });
  assert.deepEqual(candidates.map((c) => [c.ticket, c.verdict]), [['P-1', 'refused'], ['P-2', 'refused'], ['P-3', 'admissible']]);
  recordTap(s, 'P-1', { result: 'ready', fingerprint: ticketFingerprint(external) });
  assert.deepEqual(await verdictOf(s, external), ['admissible', undefined]);
  assert.deepEqual(await verdictOf(s, { ...external, version: 9 }), ['admissible', undefined], 'claims and releases do not void it');
  assert.deepEqual(await verdictOf(s, { ...external, description: 'edited later' }), UNAPPROVED, 'an edit voids it');
});

test('BULLPEN-256: after the cutover a release-reviewer ticket is trusted only when Workbench authenticated it; a coordinator\'s never', async () => {
  const from = (id: string, createdBy: string, createdByAuthenticated: boolean): WorkbenchTicket => ({ ...ticket(id, 'pour', 2), createdBy, createdByAuthenticated, createdAt: 2000 });
  const ready = { pour: [from('P-1', 'bullpen-release', true), from('P-2', 'bullpen-release', false), from('P-3', 'bullpen-coord-overpour-P-9', true)] };
  const candidates = await setup().run({ ready, cutover: { since: 1000 } });
  assert.deepEqual(candidates.map((c) => [c.ticket, c.verdict, c.reason]), [['P-1', 'admissible', undefined], ['P-2', ...UNAPPROVED], ['P-3', ...UNAPPROVED]]);
});

test('BULLPEN-69: only Kevin\'s own "ready" answer with a fingerprint approves', async () => {
  const s = setup();
  const external = { ...ticket('P-1', 'pour', 0), externalSource: true };
  const fingerprint = ticketFingerprint(external);
  recordTap(s, 'P-1', { result: 'ready' });
  recordTap(s, 'P-1', { result: 'needs_spec', fingerprint });
  recordTap(s, 'P-1', { result: 'ready', fingerprint }, 'leon');
  recordTap(s, 'P-2', { result: 'ready', fingerprint });
  assert.deepEqual(await verdictOf(s, external), UNAPPROVED);
});

test('BULLPEN-69: auto-dispatch never starts a needs_spec ticket, even if a listing returned one', async () => {
  const s = setup();
  const [verdict] = await verdictOf(s, { ...ticket('P-1', 'pour', 0), status: 'needs_spec' });
  assert.equal(verdict, 'refused');
});

test('BULLPEN-131: a paused Workbench project with a ready ticket yields no candidate; an active one still does', async () => {
  const s = setup();
  const ready = { pour: [ticket('P-1', 'pour', 2)], vivi: [ticket('V-1', 'vivi', 2)] };
  const candidates = await s.run({ ready, paused: ['pour'] });
  assert.deepEqual(candidates.map((candidate) => candidate.ticket), ['V-1']);
});

test('BULLPEN-133: auto-starts wait for 30 minutes after GitHub rejected the token, then try again; BULLPEN-162: per secret', async () => {
  for (const [minutesAgo, secret, starts] of [[5, undefined, 0], [45, undefined, 1], [5, 'github-keg-cli-token', 0], [5, 'github-token', 0], [5, 'github-token-other', 1]] as const) {
    const githubAuthSecret = secret === undefined ? undefined : `kv/projects/bullpen/${secret}`;
    assert.equal((await setup().run({ githubAuthFailedAt: new Date(NOW.getTime() - minutesAgo * 60_000), ...(githubAuthSecret === undefined ? {} : { githubAuthSecret }) })).length, starts, `${minutesAgo} ${secret}`);
  }
});

test('a preview listing refuses a labelled Ready ticket and writes nothing to Workbench', async () => {
  const patches: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const labelled = { ...ticket('P-2', 'pour', 2), labels: ['Human-Only'] };
  const candidates = await setup(patches).run({ ready: { pour: [labelled] } });
  assert.deepEqual(candidates.map((c) => [c.ticket, c.verdict]), [['P-2', 'refused']]);
  assert.deepEqual(patches, []);
});

const REVIEWER: Partial<WorkbenchTicket> = { projectId: 'bench', createdBy: 'bullpen-release', createdByAuthenticated: true, textEditedBy: 'bullpen-release', textEditedByAuthenticated: true };

function fileAndCheck(s: Setup, filed: WorkbenchTicket, verdict: string): void {
  appendEvent(s.db, s.redactor, { actor: 'release', kind: 'deploy', payload: { stage: 'release_finding_filed', filed: filed.id } });
  appendEvent(s.db, s.redactor, { actor: 'start-check', kind: 'self_start_check', ticket: filed.id, payload: { digest: verdictDigest(filed), verdict } });
}

test('BULLPEN-288: a hand-off keeps every hold, approval, dependency and pause, and a handed-off ticket is never started', async () => {
  const base = { ...ticket('P-1', 'pour', 2), createdAt: 1 };
  const cases: Array<[string, Partial<WorkbenchTicket>, (s: Setup, deps: HandoffCheckDeps) => void, RegExp | undefined]> = [
    ['free', {}, () => undefined, undefined],
    ['human step', { labels: ['human-step'] }, () => undefined, /human-step/],
    ['Workbench hold', { labels: ['hold'] }, () => undefined, /hold/],
    ['a security decision', { labels: ['security'] }, () => undefined, /keeps it for Kevin/],
    ['unreadable labels', { labelsUnreadable: true }, () => undefined, /cannot be read/],
    ['already handed off', { labels: ['handoff:codex-mac'] }, () => undefined, /handed off to another agent/],
    ['unmet dependency', { blockedBy: ['P-0'] }, () => undefined, /waiting_on_dependencies: P-0/],
    ['open subticket', {}, (_s, deps) => { deps.workbench.listTasks = async () => [{ ...base, id: 'P-2', parentId: 'P-1', createdAt: 1, claimActive: false, workType: '', dependsOn: [], externalSource: false }]; }, /waiting_on_subtickets: P-2/],
    ['from outside, unapproved', { externalSource: true }, () => undefined, /has not approved/],
    ['protected project, unknown creator', { projectId: 'bench', createdBy: 'stranger' }, () => undefined, /protected project/],
    ['BULLPEN-633: release reviewer, filed and checked ordinary', REVIEWER, (s) => fileAndCheck(s, { ...base, ...REVIEWER }, 'ordinary'), undefined],
    ['BULLPEN-633: release reviewer, filed and checked sensitive', REVIEWER, (s) => fileAndCheck(s, { ...base, ...REVIEWER }, 'sensitive'), /protected project/],
    ['BULLPEN-633: release reviewer, never filed', REVIEWER, () => undefined, /protected project/],
    ['Kevin\'s hold', {}, (s) => { placeHold(s.db, s.redactor, { ticket: 'P-1', reason: 'wait', actor: 'kevin', until: undefined, now: NOW }); }, /held by Kevin/],
    ['starts paused', {}, (s) => writeLiveOverride(s.db, 'starts_paused', { value: 1, setBy: 'kevin', setAt: NOW }), /paused/],
    ['paused Workbench project', {}, (_s, deps) => { deps.workbench.listProjects = async () => [{ id: 'pour', name: 'pour', status: 'paused' }]; }, /paused or archived/],
    ['directive off', {}, (s) => { setDirectiveActive(s.db, 0, false); }, /inactive_directive/],
    ['start cap reached', {}, (s) => recordAutoDispatches(s, 'P-1', 3), /cap reached/],
  ];
  for (const [label, overrides, prepare, reason] of cases) {
    const s = setup();
    const workbench = { listProjects: async () => [], listTasks: async () => [] } as unknown as WorkbenchClient;
    const deps: HandoffCheckDeps = { db: s.db, projects: PROJECTS, workbench, selfTrustedCreators: [], authCutover: async () => ({}), now: () => NOW };
    prepare(s, deps);
    const refusal = await refuseHandoff(deps, { ...base, ...overrides });
    if (reason === undefined) assert.equal(refusal, undefined, label);
    else assert.match(refusal ?? '', reason, label);
  }
  const patches: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const [candidate] = await setup(patches).run({ writeBlocks: true, ready: { pour: [{ ...base, labels: ['handoff:codex-mac'] }] } });
  assert.equal(candidate?.verdict, 'refused');
  assert.match(candidate?.reason ?? '', /handoff:codex-mac/);
  assert.deepEqual(patches, [], 'and it stays Ready for the other agent');
});

test('the queue shows that open volleyball is reserved, tickets filed later included, and it is never handed off', async () => {
  const project: ProjectConfig = { name: 'open-volleyball-analysis', kind: 'code', workbenchProject: 'openvball', repo: 'r', testCommand: [], deploy: { kind: 'none' } };
  const s = setup();
  const candidates = await s.run({ projects: [project], ready: { openvball: [ticket('OPENVBALL-900', 'openvball', 0)] } });
  assert.deepEqual(candidates.map((c) => [c.ticket, c.verdict, c.reason]), [['OPENVBALL-900', 'refused', HELD_PROJECT_REASON]]);
  const handoff = await refuseHandoff({ db: s.db, projects: [project], workbench: { listProjects: async () => [] } as unknown as HandoffCheckDeps['workbench'], selfTrustedCreators: [], authCutover: async () => ({}), now: () => NOW }, ticket('OPENVBALL-900', 'openvball', 2));
  assert.equal(handoff, HELD_PROJECT_REASON);
});

test('SITE-94: a ticket Workbench holds from dispatch is refused with its reason, not offered until claim fails', async () => {
  const reason = 'MS-1 is on a dispatch hold while it is planned';
  const held = { ...ticket('P-1', 'pour', 2), dispatchHold: reason };
  const s = setup();
  const candidates = await s.run({ ready: { pour: [held, ticket('P-2', 'pour', 2)] } });
  assert.deepEqual(candidates.map((c) => [c.ticket, c.verdict, c.reason, c.held]), [['P-1', 'refused', `<untrusted source="workbench">${reason}</untrusted>`, true], ['P-2', 'admissible', undefined, undefined]]);
});

test('BULLPEN infra path: Kevin\'s own infra ticket is offered with no start approval, one he did not write still goes by it', async () => {
  const infra: ProjectConfig = { name: 'infra', kind: 'code', workbenchProject: 'infra', repo: 'r', testCommand: [], deploy: { kind: 'none' }, deniedPaths: ['.github/**'], sideBranch: true };
  const own = { ...ticket('INFRA-1', 'infra', 2), createdByAuthenticated: true, textEditedBy: 'human', textEditedByAuthenticated: true };
  const other = { ...own, id: 'INFRA-2', createdBy: 'claude-mac', textEditedBy: 'codex-mac' };
  const found = await setup().run({ projects: [infra], ready: { infra: [own, other] } });
  const byId = new Map(found.map((candidate) => [candidate.ticket, candidate]));
  assert.equal(byId.get('INFRA-1')?.verdict, 'admissible', byId.get('INFRA-1')?.reason);
  assert.equal(byId.get('INFRA-1')?.start, undefined);
  assert.equal(byId.get('INFRA-2')?.start?.status, 'approved', 'its start is read from Kevin\'s approval');
  const { sideBranch: _sideBranch, ...plain } = infra;
  const [withoutPath] = await setup().run({ projects: [plain], ready: { infra: [own] } });
  assert.equal(withoutPath?.start?.status, 'approved', 'without the side-branch path the same ticket goes by the approval');
});

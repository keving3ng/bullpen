import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchTaskDetail } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { capabilityFingerprint, sweepCapabilities, weeklyCapabilityReport } from '../triage/capability-ledger.js';
import type { CapabilityConfig } from '../triage/capability-ledger.js';
import type { CapabilityGap, CapabilityReason } from '../triage/preflight.js';
import { planReroute } from './policy.js';
import type { RerouteAgent, RerouteMode } from './policy.js';
import { GATE_MIN_CHECKED, rerouteGate, rerouteReport, weeklyRerouteLine } from './report.js';
import { createRerouter, OFFER_TTL_MS, REROUTE_AGENT } from './router.js';
import type { RerouterDeps } from './router.js';
import { MAX_TRANSFERS_PER_TICKET, openTransfers, recommendationsSince, transfersSince } from './store.js';

const SITE: ProjectConfig = { name: 'site', kind: 'code', workbenchProject: 'site', repo: 'https://github.com/kev/site.git', testCommand: ['t'], deploy: { kind: 'push' } };
const CAPABILITY: CapabilityConfig = { projects: [SITE], isProtected: () => false };
const CODEX: RerouteAgent = { name: 'codex-mac', handles: ['needs_bigger_model', 'no_bullpen_project'], workbenchProjects: ['site', 'garden'], workbenchWrite: true };
const START = new Date('2027-01-04T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const EPOCH = new Date(0);

function task(id: string, overrides: Partial<WorkbenchTaskDetail> = {}): WorkbenchTaskDetail {
  return {
    id, projectId: 'site', title: 'Review the router', description: 'Re-review the router at max effort.', acceptance: 'findings filed', status: 'ready', version: 1,
    labels: ['router'], priority: 1, createdAt: 0, claimActive: false, workType: 'planned', dependsOn: ['SITE-1'], createdBy: 'human', externalSource: false, ...overrides,
  };
}

interface World {
  deps: RerouterDeps;
  tickets: Map<string, WorkbenchTaskDetail>;
  owners: Map<string, string>;
  writes: string[];
  comments: string[];
  shapes: unknown[];
  fail: Map<string, () => Error | undefined>;
  tick(): Promise<void>;
  claimAs(agent: string, id: string): void;
  unclaim(id: string, status?: string): void;
  later(ms: number): void;
  ended(): Array<[string, string]>;
}

function world(options: { mode?: RerouteMode; tickets?: WorkbenchTaskDetail[]; agents?: RerouteAgent[]; proven?: boolean } = {}): World {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  let now = START;
  const tickets = new Map((options.tickets ?? [task('SITE-9')]).map((ticket) => [ticket.id, ticket]));
  const owners = new Map<string, string>();
  const writes: string[] = [];
  const comments: string[] = [];
  const shapes: unknown[] = [];
  const fail = new Map<string, () => Error | undefined>();
  const settings = { mode: options.mode ?? 'on', agents: options.agents ?? [CODEX] };
  const find = (id: string): WorkbenchTaskDetail => {
    const ticket = tickets.get(id);
    if (ticket === undefined) throw new WorkbenchError('not found', 404);
    return ticket;
  };
  const change = (id: string, patch: Partial<WorkbenchTaskDetail>): WorkbenchTaskDetail => {
    const next = { ...find(id), ...patch, version: find(id).version + 1 };
    tickets.set(id, next);
    return next;
  };
  const called = (name: string, id: string): void => {
    if (name !== 'read') writes.push(`${name} ${id}`);
    const error = fail.get(name)?.();
    if (error !== undefined) throw error;
  };
  const held = (id: string, token: string | undefined): void => {
    const owner = owners.get(id);
    if (owner !== undefined && token !== owner) throw new WorkbenchError('claimed by another agent', 409);
  };
  const deps: RerouterDeps = {
    db, redactor, capability: CAPABILITY, settings, now: () => now,
    isProtectedTicket: (ticket) => ticket.projectId === 'bullpen',
    refuse: async () => undefined,
    workbench: {
      async getTicketState(id) {
        called('read', id);
        const owner = owners.get(id);
        return { ticket: find(id), blocker: undefined, claimActive: owner !== undefined, ...(owner === undefined ? {} : { claimOwner: owner }) };
      },
      async updateTicket(id, version, patch, token) {
        called('patch', id);
        held(id, token);
        if (find(id).version !== version) throw new WorkbenchError('version conflict', 409);
        return change(id, patch as Partial<WorkbenchTaskDetail>);
      },
      async claim(id) {
        called('claim', id);
        if (owners.has(id) || find(id).status !== 'ready') throw new WorkbenchError('already claimed', 409);
        owners.set(id, REROUTE_AGENT);
        return { claimToken: REROUTE_AGENT, ticket: change(id, { status: 'in_progress', claimActive: true }) };
      },
      async release(id, token) {
        called('release', id);
        held(id, token);
        owners.delete(id);
        change(id, { status: 'ready', claimActive: false });
      },
      async comment(id, body, shape) {
        called('comment', id);
        comments.push(body);
        if (shape !== undefined) shapes.push(shape);
      },
    },
  };
  const reroute = createRerouter(deps);
  if (options.proven !== false) prove(db);
  return {
    deps, tickets, owners, writes, comments, shapes, fail,
    async tick() {
      const open = [...tickets.values()].filter((ticket) => ticket.status !== 'done' && ticket.status !== 'cancelled');
      const listed = [...new Set([...open.map((ticket) => ticket.projectId), 'site'])].map((projectId) => ({ projectId, open: open.filter((ticket) => ticket.projectId === projectId) }));
      sweepCapabilities(db, redactor, listed, CAPABILITY, now);
      await reroute(listed);
    },
    claimAs(agent, id) {
      owners.set(id, agent);
      change(id, { status: 'in_progress', claimActive: true });
    },
    unclaim(id, status = 'ready') {
      owners.delete(id);
      change(id, { status, claimActive: false });
    },
    later(ms) { now = new Date(now.getTime() + ms); },
    ended: () => transfersSince(db, EPOCH).filter((transfer) => transfer.endedAt !== undefined).map((transfer) => [transfer.state, transfer.detail ?? '']),
  };
}

function prove(db: RerouterDeps['db'], outcomes: Partial<Record<'confirmed' | 'misroute' | 'false_block', number>> = { confirmed: GATE_MIN_CHECKED }, ageMs = 8 * DAY_MS): void {
  const at = new Date(START.getTime() - ageMs).toISOString();
  for (const [outcome, count] of Object.entries(outcomes)) {
    for (let i = 0; i < count; i += 1) {
      db.prepare("INSERT INTO reroute_recommendations (ticket, workbench_project, version, text_fingerprint, reasons, agent, why, created_at, outcome, settled_at) VALUES (?, 'site', 1, 'old', 'needs_bigger_model', 'codex-mac', '', ?, ?, ?)")
        .run(`OLD-${outcome}-${i}`, at, outcome, at);
    }
  }
}

const labelsOf = (w: World, id = 'SITE-9'): string[] | undefined => w.tickets.get(id)?.labels;
const gap = (reason: CapabilityReason): CapabilityGap => ({ reason, evidence: 'secret ticket words', route: 'handoff', remedy: `fix ${reason}`, owner: 'kevin' });

test('BULLPEN-288: only an agent trusted for the reason, the project and Workbench writes gets a ticket; policy, human and protected work is explained', () => {
  const base = { gaps: [gap('needs_bigger_model')], workbenchProject: 'site', protectedProject: false, agents: [CODEX] };
  const cases: Array<[string, Parameters<typeof planReroute>[0], string]> = [
    ['eligible', base, 'codex-mac'],
    ['the second agent when the first is not eligible', { ...base, agents: [{ ...CODEX, name: 'other', workbenchWrite: false }, CODEX] }, 'codex-mac'],
    ['protected project', { ...base, protectedProject: true }, 'protected_project'],
    ['a Mac step beside a routable gap', { ...base, gaps: [gap('needs_bigger_model'), gap('needs_kevins_mac')] }, 'human_step'],
    ['a docs-only project refusing code', { ...base, gaps: [gap('code_in_docs_project')] }, 'policy'],
    ['a project with no deploy', { ...base, gaps: [gap('no_deploy'), gap('needs_bigger_model')] }, 'policy'],
    ['another repository', { ...base, gaps: [gap('other_repo')] }, 'not_transferable'],
    ['no agents', { ...base, agents: [] }, 'no_authorized_agent'],
    ['no write trust', { ...base, agents: [{ ...CODEX, workbenchWrite: false }] }, 'no_authorized_agent'],
    ['no permission for the project', { ...base, workbenchProject: 'home' }, 'no_authorized_agent'],
    ['cannot do it either', { ...base, agents: [{ ...CODEX, handles: ['no_bullpen_project'] }] }, 'no_authorized_agent'],
    ['already gave it back', { ...base, tried: new Set(['codex-mac']) }, 'no_authorized_agent'],
  ];
  for (const [label, input, expected] of cases) {
    const plan = planReroute(input);
    assert.equal(plan.kind === 'route' ? plan.agent : plan.why, expected, label);
    if (plan.kind === 'route') continue;
    assert.ok(plan.explanation.includes(`fix ${input.gaps[0]?.reason}`), `${label}: says what to do next`);
    assert.equal(plan.explanation.includes('secret ticket words'), false, `${label}: no ticket text`);
  }
});

test('BULLPEN-288: shadow mode writes nothing to Workbench and compares each suggestion with what happened', async () => {
  const ids = ['SITE-10', 'SITE-11', 'SITE-12', 'SITE-13', 'SITE-14', 'SITE-15', 'SITE-16'];
  const w = world({ mode: 'shadow', tickets: ids.map((id) => task(id)) });
  await w.tick();
  await w.tick();
  const endRun = (id: string, outcome: string, reason: string | null): unknown => w.deps.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome, reason) VALUES (?, 'site', ?, 0, 'ended', ?, ?, ?, ?)")
    .run(`run-${id}`, id, START.toISOString(), START.toISOString(), outcome, reason);
  endRun('SITE-10', 'done', null);
  endRun('SITE-11', 'blocked', 'this needs a bigger model');
  endRun('SITE-16', 'blocked', 'tests fail');
  w.claimAs('codex-mac', 'SITE-12');
  w.claimAs('claude-mac', 'SITE-13');
  w.unclaim('SITE-14', 'done');
  w.tickets.set('SITE-15', task('SITE-15', { description: 'Fix the footer.' }));
  await w.tick();
  const outcomes = recommendationsSince(w.deps.db, START).filter((row) => row.ticket.startsWith('SITE')).map((row) => [row.ticket, row.agent, row.outcome]).sort();
  assert.deepEqual(outcomes, [
    ['SITE-10', 'codex-mac', 'false_block'], ['SITE-11', 'codex-mac', 'confirmed'], ['SITE-12', 'codex-mac', 'confirmed'], ['SITE-13', 'codex-mac', 'misroute'],
    ['SITE-14', 'codex-mac', 'unverified'], ['SITE-15', 'codex-mac', 'superseded'], ['SITE-16', 'codex-mac', undefined],
  ]);
  assert.deepEqual([w.writes, transfersSince(w.deps.db, EPOCH)], [[], []]);
  const report = rerouteReport(w.deps.db, START);
  assert.deepEqual([report.mismatches, report.routed, report.confirmed, report.falseBlocks, report.misroutes, report.unverified], [7, 7, 2, ['SITE-10'], ['SITE-13'], 1]);
  assert.match(weeklyRerouteLine(report, 'shadow', { open: true }) ?? '', /suggestions only.*7 tickets a run cannot do, 7 with an agent.*1 a run could do after all \(SITE-10\), 1 for the wrong agent \(SITE-13\)/);
});

test('BULLPEN-288: transfers stay off until a week of suggestions and the weekly baseline are accurate enough', async () => {
  const cases: Array<[string, Parameters<typeof prove>[1], number, { incorrectBlocks?: string[]; coverage?: number }, RegExp | undefined]> = [
    ['accurate', { confirmed: 10, misroute: 1 }, 8 * DAY_MS, {}, undefined],
    ['nothing compared', {}, 0, {}, /less than a week/],
    ['too young', { confirmed: 10 }, DAY_MS, {}, /less than a week/],
    ['too few', { confirmed: 9 }, 8 * DAY_MS, {}, /only 9 of the 10/],
    ['false blocks', { confirmed: 10, false_block: 2 }, 8 * DAY_MS, {}, /17% of suggestions were wrong/],
    ['the check covers too little', { confirmed: 10 }, 8 * DAY_MS, { coverage: 0.5 }, /covers 50%/],
    ['the check itself is wrong', { confirmed: 10 }, 8 * DAY_MS, { incorrectBlocks: ['SITE-2'] }, /50% of the week's flagged/],
  ];
  for (const [label, outcomes, age, baseline, reason] of cases) {
    const { deps } = world({ proven: false });
    prove(deps.db, outcomes, age);
    const weekly = { ...weeklyCapabilityReport(deps.db, capabilityFingerprint(CAPABILITY), START), unavailable: 1, ...baseline };
    const gate = rerouteGate(deps.db, weekly, START);
    assert.equal(gate.open, reason === undefined, label);
    if (!gate.open) assert.match(gate.reason, reason ?? /^$/, label);
  }
  const w = world({ proven: false });
  await w.tick();
  assert.deepEqual(w.writes, [], 'on, but unproven: nothing is written');
  assert.match(recommendationsSince(w.deps.db, START)[0]?.waitingOn ?? '', /less than a week/);
});

test('BULLPEN-288: a transfer keeps status, priority, labels and dependencies, has one owner throughout, and counts once finished', async () => {
  const w = world();
  await w.tick();
  const { version: _version, ...after } = w.tickets.get('SITE-9') ?? task('SITE-0');
  const { version: _before, ...before } = task('SITE-9', { labels: ['router', 'handoff:codex-mac'] });
  assert.deepEqual(after, before);
  assert.deepEqual(w.writes, ['claim SITE-9', 'patch SITE-9', 'comment SITE-9', 'release SITE-9'], 'changed only under Bullpen\'s claim');
  assert.match(w.comments[0] ?? '', /claim this ticket before you start[\s\S]*gives no approval/);
  assert.deepEqual(w.shapes, [{ type: 'note', to: 'codex-mac' }], 'BULLPEN-621: the offer is a note to the agent it names');
  await w.tick();
  assert.equal(w.writes.length, 4, 'a repeated event does nothing');
  w.claimAs('codex-mac', 'SITE-9');
  await w.tick();
  assert.equal(openTransfers(w.deps.db)[0]?.state, 'accepted');
  w.unclaim('SITE-9', 'done');
  await w.tick();
  assert.deepEqual(w.ended(), [['completed', 'codex-mac finished the ticket']]);
  const report = rerouteReport(w.deps.db, START);
  assert.deepEqual([report.transfersSucceeded, report.transfersFailed, report.avoidedRuns, report.confirmed], [1, 0, 1, 1]);
  const steps = listEvents(w.deps.db, 0, 100).filter((event) => event.kind === 'reroute').map((event) => event.payload['step']);
  assert.deepEqual(steps, ['suggested', 'reserved', 'offered', 'accepted', 'completed', 'checked'], 'audit history');
});

test('BULLPEN-288: concurrent ticks and claims leave one owner and one open transfer', async () => {
  const twice = world();
  await Promise.all([twice.tick(), twice.tick()]);
  assert.equal(twice.writes.filter((write) => write.startsWith('claim')).length, 1);
  const second = world();
  const other = createRerouter(second.deps);
  const listed = [{ projectId: 'site', open: [task('SITE-9')] }];
  sweepCapabilities(second.deps.db, second.deps.redactor, listed, CAPABILITY, START);
  await Promise.all([other(listed), createRerouter(second.deps)(listed)]);
  assert.equal(second.writes.filter((write) => write.startsWith('claim')).length, 1, 'two routers on one database');
  assert.equal(openTransfers(second.deps.db).length, 1);
  const raced = world();
  raced.fail.set('claim', () => { raced.claimAs('claude-mac', 'SITE-9'); return undefined; });
  await raced.tick();
  assert.deepEqual([raced.owners.get('SITE-9'), labelsOf(raced), raced.ended()], ['claude-mac', ['router'], [['failed', 'Workbench refused the claim: already claimed']]]);
});

test('BULLPEN-288: a Workbench failure at any step ends with no label left behind, or a take-back that is retried', async () => {
  const down = (): Error => new WorkbenchError('workbench unreachable', 0, 'unavailable');
  for (const step of ['claim', 'patch', 'comment']) {
    const w = world();
    let failures = step === 'claim' ? 1 : 2;
    w.fail.set(step, () => (failures-- > 0 ? down() : undefined));
    await w.tick();
    w.fail.clear();
    w.deps.settings.mode = 'shadow';
    await w.tick();
    assert.deepEqual([labelsOf(w), w.owners.size, w.ended().map(([state]) => state)], [['router'], 0, ['failed']], step);
  }
  const stuck = world();
  stuck.fail.set('comment', down);
  let patches = 0;
  stuck.fail.set('patch', () => (++patches === 2 ? down() : undefined));
  await stuck.tick();
  assert.equal(openTransfers(stuck.deps.db)[0]?.state, 'returning', 'the label could not be taken off');
  await stuck.tick();
  assert.equal(openTransfers(stuck.deps.db)[0]?.state, 'returning', 'waits for the lease to end');
  stuck.unclaim('SITE-9');
  stuck.deps.settings.mode = 'shadow';
  await stuck.tick();
  assert.deepEqual([labelsOf(stuck), stuck.ended().map(([state]) => state)], [['router'], ['failed']]);
  const restarted = world();
  restarted.fail.set('patch', () => { throw new WorkbenchError('stopped here', 500); });
  restarted.fail.set('release', down);
  await restarted.tick();
  restarted.fail.clear();
  restarted.deps.db.prepare("UPDATE reroute_transfers SET state = 'reserved', ends_as = NULL, detail = NULL").run();
  restarted.unclaim('SITE-9');
  restarted.deps.settings.mode = 'shadow';
  await restarted.tick();
  assert.deepEqual(restarted.ended(), [['failed', 'Bullpen restarted during the hand-off']]);
  const unreleased = world();
  unreleased.fail.set('release', down);
  await unreleased.tick();
  await unreleased.tick();
  assert.equal(openTransfers(unreleased.deps.db)[0]?.state, 'offered', 'Bullpen\'s own lingering claim is not another agent');
});

test('BULLPEN-288: the ticket is checked again before and under the claim, and an open offer is withdrawn when a check fails', async () => {
  const edit = (w: World, patch: Partial<WorkbenchTaskDetail>): undefined => {
    w.tickets.set('SITE-9', { ...(w.tickets.get('SITE-9') ?? task('SITE-9')), ...patch });
    return undefined;
  };
  const underClaim: Array<[string, (w: World) => void, RegExp]> = [
    ['text edited', (w) => edit(w, { description: 'Review it at max effort, and more.' }), /text changed/],
    ['moved', (w) => edit(w, { projectId: 'garden' }), /moved to another project/],
    ['held', (w) => { w.deps.refuse = async () => 'held by Kevin: wait'; }, /held by Kevin/],
    ['trust withdrawn', (w) => { w.deps.settings.agents = [{ ...CODEX, workbenchWrite: false }]; }, /not trusted to write/],
    ['stale evidence', (w) => w.later(3 * 60 * 60 * 1000), /out of date/],
  ];
  for (const [label, alter, reason] of underClaim) {
    const w = world();
    w.fail.set('claim', () => { alter(w); return undefined; });
    await w.tick();
    assert.match(w.ended()[0]?.[1] ?? '', reason, label);
    assert.deepEqual([labelsOf(w), w.owners.size], [['router'], 0], label);
    const early = world();
    let reads = 0;
    early.fail.set('read', () => { if (++reads === 1) alter(early); return undefined; });
    await early.tick();
    assert.deepEqual(early.writes, [], `${label}: before the claim nothing is written`);
    assert.match(recommendationsSince(early.deps.db, EPOCH).find((row) => row.ticket === 'SITE-9')?.waitingOn ?? '', reason, label);
  }
  const offered = world();
  await offered.tick();
  offered.deps.refuse = async (ticket) => (ticket.labels.includes('handoff:codex-mac') ? 'label not stripped' : 'held by Kevin: wait');
  await offered.tick();
  assert.deepEqual([labelsOf(offered), offered.ended()], [['router'], [['returned', 'held by Kevin: wait']]]);
  const taken = world();
  await taken.tick();
  edit(taken, { labels: ['router', 'handoff:foreground'] });
  await taken.tick();
  assert.deepEqual([labelsOf(taken), taken.ended()[0]?.[0]], [['router', 'handoff:foreground'], 'returned'], 'BULLPEN-176: taking an offer back keeps the hand-off to Kevin\'s laptop agent');
});

test('BULLPEN-288: a ticket never goes back to an agent that had it, and at most three transfers a week are tried', async () => {
  const ways: Array<[string, (w: World) => void, string, number]> = [
    ['not claimed in a day', (w) => w.later(OFFER_TTL_MS), 'returned', 0],
    ['given back', (w) => w.unclaim('SITE-9'), 'returned', 1],
    ['blocked by the agent', (w) => w.unclaim('SITE-9', 'blocked'), 'returned', 1],
    ['claimed by another agent', (w) => w.claimAs('claude-mac', 'SITE-9'), 'misrouted', 1],
  ];
  for (const [label, act, state, misroutes] of ways) {
    const w = world();
    await w.tick();
    if (label.startsWith('given') || label.startsWith('blocked')) {
      w.claimAs('codex-mac', 'SITE-9');
      await w.tick();
    }
    act(w);
    await w.tick();
    if (label.startsWith('claimed')) w.unclaim('SITE-9');
    for (let i = 0; i < 3; i += 1) await w.tick();
    assert.deepEqual([labelsOf(w), w.ended().map(([end]) => end)], [['router'], [state]], label);
    assert.equal(rerouteReport(w.deps.db, w.deps.now()).misroutes.length, misroutes, label);
    if (!label.startsWith('blocked')) assert.equal(w.comments.filter((body) => body.includes('already had this ticket and gave it back')).length, 1, `${label}: explained once`);
  }
  const failing = world();
  failing.fail.set('claim', () => new WorkbenchError('refused', 409));
  for (let i = 0; i < 6; i += 1) await failing.tick();
  assert.equal(failing.writes.length, MAX_TRANSFERS_PER_TICKET);
});

test('BULLPEN-288: turning hand-offs off takes back unclaimed offers and leaves claimed work with its owner', async () => {
  for (const mode of ['off', 'shadow'] as const) {
    const w = world({ tickets: [task('SITE-9'), task('SITE-8')] });
    await w.tick();
    w.claimAs('codex-mac', 'SITE-8');
    w.deps.settings.mode = mode;
    await w.tick();
    assert.deepEqual([labelsOf(w), w.ended()], [['router'], [['rolled_back', 'hand-offs were turned off']]], mode);
    assert.deepEqual([w.owners.get('SITE-8'), labelsOf(w, 'SITE-8'), openTransfers(w.deps.db)[0]?.state], ['codex-mac', ['router', 'handoff:codex-mac'], 'accepted'], mode);
  }
});

test('BULLPEN-288: work no agent may take gets one actionable comment and no transfer', async () => {
  const mac = task('SITE-20', { description: 'Run the skill on Kevin\'s Mac.' });
  const w = world({ tickets: [mac, task('BULLPEN-1', { projectId: 'bullpen' })] });
  await w.tick();
  await w.tick();
  assert.deepEqual(w.writes, ['comment SITE-20', 'comment BULLPEN-1']);
  assert.match(w.comments[0] ?? '', /hands on Kevin's Mac.*Next step: .*hand it to his foreground agent/);
  assert.match(w.comments[1] ?? '', /protected project/);
});

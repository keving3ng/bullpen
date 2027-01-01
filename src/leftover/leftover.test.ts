import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, chown, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { commentParts } from '../clients/comment-parts.js';
import { WorkbenchError, type WorkbenchClient, type WorkbenchTicket } from '../clients/workbench.js';
import { parseReading } from './meter.js';
import { advisedRun } from './advisor.js';
import { handOverSaved, nextClaim, type QueueDeps } from './queue.js';
import { openDatabase } from '../store/db.js';
import { upsertHold } from '../store/holds.js';
import { appendEvent } from '../store/events.js';
import { verdictDigest, SELF_START_CHECK_EVENT, type CheckVerdict } from '../scheduler/self-start-rule.js';
import { publicEvent } from '../web/chat-privacy.js';
import { lastReading } from '../usage/chatgpt-meter.js';
import { Redactor } from '../store/redact.js';
import { handleChatgptCommand } from './command.js';
import { proveIsolation } from './isolation-proof.js';
import { decide, stopReason, type Reading } from './rule.js';
import { quietLog, recordingMeter } from './runner.js';
import { isSwitchedOff, sqliteAttempts } from './store.js';
import { processesOf, type Box } from './users.js';
import { hasSecretShape, signInValues } from './scan.js';
import { publish, type Repo } from './work.js';
import { tick, type Claim, type Outcome, type TickDeps } from './tick.js';

const RESET = Date.parse('2027-01-03T00:27:00-05:00') / 1000;
const FRIDAY_NOON = new Date('2027-01-01T12:00:00-05:00');
const reading = (over: Partial<Reading> = {}): Reading => ({
  weekUsed: 35, windowUsed: 0, windowResetsAt: RESET, weekResetsAt: RESET, usageAllowed: true, hasCredits: false, ...over,
});

test('BULLPEN-531: the rule starts and stops at the plan thresholds', () => {
  const cases: [string, Partial<Reading>, string, boolean][] = [
    ['worked example, before 6:27 PM', {}, '2027-01-01T18:26:00-05:00', false],
    ['worked example, at 6:27 PM', {}, '2027-01-01T18:27:00-05:00', true],
    ['nothing used starts 45 h ahead', { weekUsed: 0 }, '2027-01-01T03:27:00-05:00', true],
    ['week at 90%', { weekUsed: 90 }, '2027-01-02T23:00:00-05:00', false],
    ['window at 80%', { windowUsed: 80 }, '2027-01-02T23:00:00-05:00', false],
    ['reset moved earlier starts sooner', { weekResetsAt: RESET - 86_400 }, '2027-01-01T12:00:00-05:00', true],
    ['purchased credits', { hasCredits: true }, '2027-01-02T23:00:00-05:00', false],
    ['usage not allowed', { usageAllowed: false }, '2027-01-02T23:00:00-05:00', false],
    ['reset time passed', {}, '2027-01-04T00:00:00-05:00', false],
  ];
  for (const [name, over, at, run] of cases) assert.equal(decide(reading(over), new Date(at)).run, run, name);
  assert.match(stopReason(reading({ weekResetsAt: RESET + 604_800 }), RESET) ?? '', /reset/, 'a run never spends the new week');
  assert.throws(() => parseReading({ rateLimits: { primary: {} } }), /window/, 'unreadable meter');
  const rateLimits = { primary: { windowDurationMins: 300, usedPercent: 1, resetsAt: 100 }, secondary: { windowDurationMins: 10_080, usedPercent: 2, resetsAt: 200 } };
  const read = parseReading({ rateLimits });
  assert.deepEqual([read.windowUsed, read.windowResetsAt, read.weekUsed, read.weekResetsAt], [1, 100, 2, 200], 'BULLPEN-598: each window keeps its own reset');
});

test('BULLPEN-641: the ChatGPT job saves each meter reading for usage_status', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let current = reading();
  let now = FRIDAY_NOON;
  const meter = recordingMeter({ db, now: () => now }, async () => current);
  for (const [at, windowUsed, weekUsed] of [['2027-01-01T17:00:00Z', 4, 35], ['2027-01-01T17:05:00Z', 12, 37]] as const) {
    now = new Date(at);
    current = reading({ windowUsed, weekUsed, windowResetsAt: RESET - 86_400 });
    assert.deepEqual(await meter(), current);
    assert.deepEqual(lastReading(db), {
      fiveHour: { usedPercent: windowUsed, resetsAt: '2027-01-02T05:27:00.000Z' },
      week: { usedPercent: weekUsed, resetsAt: '2027-01-03T05:27:00.000Z' },
      readAt: now.toISOString(),
    }, at);
  }
});

function claimFor(ticketId: string, handed: Outcome[]): Claim {
  const handBack = async (outcome: Outcome): Promise<void> => void handed.push(outcome);
  return { job: { ticketId, projectId: 'bullpen', prompt: 'p', writes: true }, handBack };
}

function fakeTick(readings: Reading[], work: TickDeps['work']): { deps: TickDeps; handed: Outcome[]; events: unknown[] } {
  const handed: Outcome[] = [];
  const events: unknown[] = [];
  const waiting = ['A-1', 'A-2'];
  const deps: TickDeps = {
    now: () => new Date('2027-01-02T12:00:00-05:00'),
    halted: () => undefined,
    meter: async () => readings.shift() ?? reading({ weekUsed: 90 }),
    handOverSaved: async () => undefined,
    nextClaim: async () => {
      const id = waiting.shift();
      return id === undefined ? undefined : claimFor(id, handed);
    },
    work,
    log: (event) => void events.push(event['event']),
  };
  return { deps, handed, events };
}

test('BULLPEN-531: jobs run one by one until the meter says stop, logging usage around each', async () => {
  const { deps, handed, events } = fakeTick([reading(), reading()], async () => ({ kind: 'nothing' }));
  await tick(deps);
  assert.equal(handed.length, 1);
  assert.deepEqual(events, ['start', 'end', 'idle']);
});

test('BULLPEN-597: an unreadable or used-up meter claims nothing and logs one line until something changes', async () => {
  const stopped = async (): Promise<Reading> => reading({ weekUsed: 90 });
  const broken = async (): Promise<Reading> => {
    throw new Error('usage meter closed without an answer');
  };
  const cases: [string, TickDeps['meter'], RegExp, string | undefined][] = [
    ['unreadable', broken, /could not be read/, 'the ChatGPT usage meter could not be read'],
    ['used up', stopped, /week 90% used/, undefined],
  ];
  for (const [name, meter, reason, skipped] of cases) {
    const lines: Record<string, unknown>[] = [];
    const { deps, handed } = fakeTick([], async () => ({ kind: 'nothing' }));
    const log = quietLog((event) => void lines.push(event));
    let claims = 0;
    const nextClaim = async (): Promise<undefined> => void (claims += 1);
    for (const attempt of [1, 2]) assert.equal(await tick({ ...deps, meter, nextClaim, log }), skipped, `${name} ${attempt}`);
    assert.equal(claims, 0, name);
    assert.deepEqual(handed, [], name);
    assert.equal(lines.length, 1, name);
    assert.match(String(lines[0]?.['reason']), reason, name);
    log({ event: 'start' });
    await tick({ ...deps, meter, nextClaim, log });
    assert.equal(lines.length, 3, `${name}: logged again after other work`);
  }
});

test('BULLPEN-597: a meter that fails after a finished job still records the end', async () => {
  const { deps, handed, events } = fakeTick([], async () => ({ kind: 'nothing' }));
  let reads = 0;
  const meter = async (): Promise<Reading> => {
    reads += 1;
    if (reads > 1) throw new Error('usage meter closed without an answer');
    return reading();
  };
  await tick({ ...deps, meter });
  assert.deepEqual(handed, [{ kind: 'nothing' }]);
  assert.deepEqual(events, ['start', 'end', 'idle']);
});

test('BULLPEN-817: a run outlives failed meter readings until three in a row, and every other stop still works', async () => {
  const unread = 'the ChatGPT usage meter could not be read 3 times in a row';
  const cases: [string, string, Outcome, number][] = [
    ['one failure', 'ok fail ok ok', { kind: 'nothing' }, 1],
    ['failures not in a row', 'fail fail ok fail fail', { kind: 'nothing' }, 4],
    ['three in a row', 'ok fail fail fail ok', { kind: 'stopped', why: unread }, 3],
    ['limit reached after a failure', 'fail full ok', { kind: 'stopped', why: 'week 90% used, stop is 90%' }, 1],
    ['switched off after a failure', 'fail off ok', { kind: 'stopped', why: 'switched off', spared: true }, 1],
  ];
  for (const [name, checks, expected, unreadEvents] of cases) {
    let current = 'ok';
    const { deps, handed, events } = fakeTick([], async (_job, stop) => {
      for (const check of checks.split(' ')) {
        current = check;
        const why = await stop();
        if (why !== undefined) return { kind: 'stopped', why };
      }
      current = 'full';
      return { kind: 'nothing' };
    });
    const meter = async (): Promise<Reading> => {
      if (current === 'fail') throw new Error('usage meter closed without an answer');
      return reading(current === 'full' ? { weekUsed: 90 } : {});
    };
    await tick({ ...deps, meter, halted: () => (current === 'off' ? 'switched off' : undefined) });
    assert.deepEqual(handed, [expected], name);
    assert.equal(events.filter((event) => event === 'unread').length, unreadEvents, name);
  }
});

test('BULLPEN-531: a limit or login failure records one line, hands the ticket back and stops', async () => {
  const { deps, handed, events } = fakeTick([reading()], async () => {
    throw new Error('sign-in expired');
  });
  await tick(deps);
  assert.deepEqual(handed, [{ kind: 'stopped', why: 'sign-in expired' }]);
  assert.deepEqual(events, ['start', 'failed']);
});

test('BULLPEN-531: the off switch stops a running job and takes no new one', async () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  const halted = (): string | undefined => (isSwitchedOff(db) ? 'switched off' : undefined);
  const { deps, handed } = fakeTick([reading(), reading()], async (_job, stop) => {
    handleChatgptCommand(db, redactor, '/chatgpt off', FRIDAY_NOON);
    return { kind: 'stopped', why: (await stop()) ?? 'kept running' };
  });
  await tick({ ...deps, halted });
  await tick({ ...deps, halted });
  assert.deepEqual(handed, [{ kind: 'stopped', why: 'switched off', spared: true }]);
  handleChatgptCommand(db, redactor, '/chatgpt on', FRIDAY_NOON);
  assert.equal(halted(), undefined);
});

function ticket(id: string, over: Partial<WorkbenchTicket> = {}): WorkbenchTicket {
  return {
    id, projectId: 'bullpen', title: 't', description: 'd', acceptance: 'a', status: 'ready', version: 1,
    labels: ['chatgpt-ok'], priority: 2, createdBy: 'claude-mac', createdByAuthenticated: true,
    textEditedBy: 'claude-mac', textEditedByAuthenticated: true, ...over,
  };
}

test('BULLPEN-531: before the week ends only a chatgpt-now ticket runs, and the limits still hold', async () => {
  const early = { weekUsed: 0, weekResetsAt: RESET + 604_800 };
  const cases: [string, Partial<Reading>, string[]][] = [
    ['inside the limits', {}, ['X-2']],
    ['window at 80%', { windowUsed: 80 }, []],
    ['reset time passed', { weekResetsAt: RESET - 604_800 }, []],
  ];
  for (const [name, over, expected] of cases) {
    const { deps: queue } = fakeQueue([ticket('X-1'), ticket('X-2', { labels: ['chatgpt-read', 'chatgpt-now'] })]);
    const ran: string[] = [];
    const { deps } = fakeTick([reading({ ...early, ...over }), reading({ ...early, ...over })], async (job) => {
      ran.push(job.ticketId);
      return { kind: 'nothing' };
    });
    await tick({ ...deps, nextClaim: (done, onlyNow) => nextClaim(queue, done, onlyNow) });
    assert.deepEqual(ran, expected, name);
  }
});

test('BULLPEN-598: the public feed shows a job event without its failure text', () => {
  const payload = { event: 'failed', ticketId: 'X-1', why: 'private' };
  const shown = publicEvent({ id: 1, ts: '', actor: 'bullpen-chatgpt', kind: 'chatgpt', payload });
  assert.deepEqual(shown?.payload, { event: 'failed', ticketId: 'X-1' });
});

test('BULLPEN-598: the advisor plans first on its own model, and a stopped advisor runs no implementer', async () => {
  const job = { ticketId: 'X-1', projectId: 'bullpen', prompt: 'the ticket', writes: true };
  const cases: [string, string | undefined, string | undefined, string[]][] = [
    ['both run', undefined, undefined, ['chatgpt_advisor', 'plan', 'chatgpt_implementer']],
    ['advisor failed', 'codex exited with 1', undefined, ['chatgpt_advisor']],
    ['limit reached after the advisor', undefined, 'week 90% used', ['chatgpt_advisor']],
    ['hour gone after the advisor', undefined, 'the job ran for an hour', ['chatgpt_advisor']],
  ];
  for (const [name, advisor, limit, expected] of cases) {
    const calls: string[] = [];
    const prompts: string[] = [];
    const why = await advisedRun(job, {
      run: async (turn) => {
        calls.push(turn.role);
        prompts.push(turn.prompt);
        return turn.role === 'chatgpt_advisor' ? advisor : undefined;
      },
      takePlan: async () => (calls.push('plan'), 'do it this way'),
      overdue: () => name.startsWith('hour'),
      stop: async () => (name.startsWith('hour') ? undefined : limit),
    });
    assert.equal(why, advisor ?? limit, name);
    assert.deepEqual(calls, expected, name);
    if (why === undefined) assert.match(prompts[1] ?? '', /the ticket[\s\S]*Advisor plan[\s\S]*do it this way/, name);
  }
});

function recordVerdict(db: DatabaseSync, checked: WorkbenchTicket, verdict: CheckVerdict): void {
  appendEvent(db, new Redactor(), { actor: 'check', kind: SELF_START_CHECK_EVENT, ticket: checked.id, payload: { digest: verdictDigest(checked), verdict } });
}

function fakeQueue(tickets: WorkbenchTicket[], pushed: string[] = []): { deps: QueueDeps; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const workbench = {
    listReady: async () => tickets,
    claim: async (id: string) => ({ claimToken: 'token', ticket: { ...(tickets.find((listed) => listed.id === id) ?? ticket(id)), claimActive: true } }),
    release: async (...args: unknown[]) => void calls.push(['release', ...args]),
    comment: async (...args: unknown[]) => void calls.push(['comment', ...args]),
  } as Partial<WorkbenchClient> as WorkbenchClient;
  const db = openDatabase(':memory:');
  for (const listed of tickets) recordVerdict(db, listed, 'ordinary');
  const attempts = sqliteAttempts(db);
  const deps = { db, workbench, attempts, projects: ['bullpen'], now: () => FRIDAY_NOON, branchExists: async (_p: string, b: string) => pushed.includes(b) };
  return { deps, calls };
}

test('BULLPEN-531: only labelled, trusted, secret-free tickets without a branch are claimed', async () => {
  const refused = [
    ticket('X-1', { labels: [] }),
    ticket('X-2', { labels: ['chatgpt-ok', 'security'] }),
    ticket('X-3', { createdByAuthenticated: false }),
    ticket('X-4', { externalSource: true }),
    ticket('X-5', { description: `token ghp_${'a'.repeat(36)}` }),
    ticket('X-6'),
    ticket('X-8', { createdBy: 'bullpen-triage' }),
  ];
  const { deps } = fakeQueue([...refused, ticket('X-7')], ['chatgpt/x-6']);
  const claim = await nextClaim(deps, new Set());
  assert.equal(claim?.job.ticketId, 'X-7');
});

test('BULLPEN-630: a ticket the start rule does not allow is not claimed', async () => {
  const cases: [string, Partial<WorkbenchTicket>, CheckVerdict | undefined][] = [
    ['never checked', {}, undefined],
    ['checked as sensitive', {}, 'sensitive'],
    ['checked as unclear', {}, 'unclear'],
    ['edited by someone untrusted', { textEditedBy: 'bullpen-triage' }, 'ordinary'],
    ['still-ask label', { labels: ['chatgpt-ok', 'money'] }, 'ordinary'],
    ['destructive command', { description: 'run rm -rf /data' }, 'ordinary'],
  ];
  for (const [name, over, verdict] of cases) {
    const { deps } = fakeQueue([]);
    const listed = ticket('X-1', over);
    deps.workbench.listReady = async () => [listed];
    if (verdict !== undefined) recordVerdict(deps.db, listed, verdict);
    assert.equal(await nextClaim(deps, new Set()), undefined, name);
  }
});

test('BULLPEN-630: a ticket Bullpen holds is not claimed until the hold ends', async () => {
  const { deps } = fakeQueue([ticket('X-1')]);
  const until = new Date(FRIDAY_NOON.getTime() + 60_000);
  upsertHold(deps.db, { ticket: 'X-1', reason: 'wait', setBy: 'kevin', setAt: FRIDAY_NOON.toISOString(), untilIso: until.toISOString() });
  assert.equal(await nextClaim(deps, new Set()), undefined);
  assert.equal((await nextClaim({ ...deps, now: () => until }, new Set()))?.job.ticketId, 'X-1');
});

test('BULLPEN-630: the claimed ticket is checked again and is what the prompt is built from', async () => {
  const cases: [string, Partial<WorkbenchTicket>][] = [
    ['text changed since the check', { description: 'changed' }],
    ['held in Workbench', { dispatchHold: 'wait' }],
    ['ask label added', { labels: ['chatgpt-ok', 'money'] }],
    ['moved to another project', { projectId: 'bench' }],
  ];
  for (const [name, over] of cases) {
    const { deps, calls } = fakeQueue([ticket('X-1'), ticket('X-2')]);
    const claim = deps.workbench.claim.bind(deps.workbench);
    deps.workbench.claim = async (id, lease) => {
      const claimed = await claim(id, lease);
      return id === 'X-1' ? { ...claimed, ticket: { ...claimed.ticket, ...over } } : claimed;
    };
    assert.equal((await nextClaim(deps, new Set()))?.job.ticketId, 'X-2', name);
    assert.deepEqual(calls.map((call) => call.slice(0, 2)), [['release', 'X-1']], name);
  }
  const { deps } = fakeQueue([ticket('X-1')]);
  const edited = ticket('X-1', { description: 'newer text', labels: ['chatgpt-read'] });
  recordVerdict(deps.db, edited, 'ordinary');
  deps.workbench.claim = async () => ({ claimToken: 'token', ticket: edited });
  const job = (await nextClaim(deps, new Set()))?.job;
  assert.match(job?.prompt ?? '', /newer text/);
  assert.equal(job?.writes, false);
  const leaked = fakeQueue([ticket('X-1')]).deps;
  const secret = ticket('X-1', { description: `token ghp_${'a'.repeat(36)}` });
  recordVerdict(leaked.db, secret, 'ordinary');
  leaked.workbench.claim = async () => ({ claimToken: 'token', ticket: secret });
  assert.equal(await nextClaim(leaked, new Set()), undefined, 'secret added before the claim');
});

test('BULLPEN-531: a refused claim is skipped, and finished or twice-stopped tickets are not rerun', async () => {
  const { deps } = fakeQueue([ticket('X-1'), ticket('X-2')]);
  const claim = deps.workbench.claim.bind(deps.workbench);
  deps.workbench.claim = async (id, lease) => {
    if (id === 'X-1') throw new WorkbenchError('blocked by another ticket', 409);
    return claim(id, lease);
  };
  for (const attempt of [1, 2]) {
    const next = await nextClaim(deps, new Set());
    assert.equal(next?.job.ticketId, 'X-2', `attempt ${attempt}`);
    await next?.handBack({ kind: 'stopped', why: 'limit' });
  }
  await (await nextClaim(deps, new Set()))?.handBack({ kind: 'stopped', why: 'limit' });
  assert.equal(await nextClaim(deps, new Set()), undefined);
  const spared = fakeQueue([ticket('X-4')]);
  for (const attempt of [1, 2, 3, 4]) {
    const next = await nextClaim(spared.deps, new Set());
    assert.ok(next, `a switched-off run is not an attempt ${attempt}`);
    await next.handBack({ kind: 'stopped', why: 'switched off', spared: true });
  }
  const fresh = fakeQueue([ticket('X-3')]);
  await (await nextClaim(fresh.deps, new Set()))?.handBack({ kind: 'nothing' });
  assert.equal(await nextClaim(fresh.deps, new Set()), undefined, 'finished');
});

test('BULLPEN-819: only the third counted stop says on the ticket that ChatGPT will not try again, and why', async () => {
  const { deps, calls } = fakeQueue([ticket('X-1')]);
  const stops: [string, boolean, number][] = [
    ['switched off', true, 0], ['limit one', false, 0], ['limit two', false, 0],
    ['paused', true, 0], ['shutdown', true, 0], [`limit three ${'x'.repeat(2000)}`, false, 1],
  ];
  for (const [why, spared, expected] of stops) {
    const claim = await nextClaim(deps, new Set());
    assert.ok(claim, why);
    await claim.handBack({ kind: 'stopped', why, spared });
    assert.equal(calls.filter(([name]) => name === 'comment').length, expected, why);
  }
  assert.equal(await nextClaim(deps, new Set()), undefined);
  const [comment] = calls.filter(([name]) => name === 'comment');
  assert.equal(comment?.[1], 'X-1');
  assert.match(String(comment?.[2]), /will not try this ticket again: 3 of its runs stopped.*limit three/);
  assert.equal(commentParts(String(comment?.[2])).length, 1, 'a long reason still makes one comment');
  assert.equal(calls.filter(([name]) => name === 'release').length, stops.length);
});

test('BULLPEN-819: a refused last comment still releases the ticket and is reported', async () => {
  const { deps, calls } = fakeQueue([ticket('X-1')]);
  deps.workbench.comment = async () => Promise.reject(new Error('comment refused'));
  for (const why of ['one', 'two']) await (await nextClaim(deps, new Set()))?.handBack({ kind: 'stopped', why });
  const last = await nextClaim(deps, new Set());
  assert.ok(last);
  await assert.rejects(last.handBack({ kind: 'stopped', why: 'three' }), /comment refused/);
  assert.equal(calls.filter(([name]) => name === 'release').length, 3);
});

test('BULLPEN-531: a branch is handed to tests and review, never merged or completed', async () => {
  const { deps, calls } = fakeQueue([ticket('X-1')]);
  const claim = await nextClaim(deps, new Set());
  await claim?.handBack({ kind: 'branch', branch: 'chatgpt/x-1' });
  assert.equal(calls.length, 1);
  assert.match(JSON.stringify(calls[0]), /independent review of origin\/chatgpt\/x-1.*"owner":"agent"/);
});

const ownUser = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };

async function pushCase(name: string, path: string, content: string, refusal: RegExp | undefined): Promise<void> {
  const job = { ticketId: 'X-1', projectId: 'bullpen', prompt: 'p', writes: true };
  const folder = await mkdtemp(join(tmpdir(), 'leftover-push-'));
  const [remote, tree, gitDir] = [join(folder, 'remote.git'), join(folder, 'tree'), join(folder, 'git', 'trusted.git')];
  const env = { PATH: process.env['PATH'] ?? '', HOME: folder, GIT_CONFIG_GLOBAL: '/dev/null' };
  const repo: Repo = { tree, gitDir, user: ownUser, env, remoteEnv: env };
  const git = (...args: string[]): string => execFileSync('git', args, { encoding: 'utf8' });
  try {
    git('init', '--quiet', '--bare', remote);
    git('clone', '--quiet', remote, tree);
    await mkdir(dirname(gitDir));
    execFileSync('cp', ['-R', join(tree, '.git'), gitDir]);
    await mkdir(dirname(join(tree, path)), { recursive: true });
    await writeFile(join(tree, path), content);
    await writeFile(join(tree, 'kept.txt'), 'kept');
    if (refusal === undefined) await publish(repo, job);
    else await assert.rejects(publish(repo, job), refusal, name);
    assert.equal(git('--git-dir', remote, 'branch', '--list').includes('chatgpt/x-1'), refusal === undefined, name);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test('BULLPEN-531: only a clean change is pushed, to its own branch', async () => {
  const cases: [string, string, string, RegExp | undefined][] = [
    ['clean', 'src.txt', 'hello', undefined],
    ['CI edit', '.github/workflows/x.yml', 'on: push', /edits CI/],
    ['nested repository left by a test run is left out', 'sub/.git/config', '[core]', undefined],
    ['secret as a file name', `ghp_${'c'.repeat(36)}`, '', /secret-shaped/],
    ['secret hidden as binary', 'a.bin', `\0ghp_${'b'.repeat(36)}`, /secret-shaped/],
  ];
  for (const [name, path, content, refusal] of cases) await pushCase(name, path, content, refusal);
});

const NOBODY = 65_534;

test('BULLPEN-531: the job does not start when its user can read a private file', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'leftover-proof-'));
  const user = ownUser.uid === 0 ? { uid: NOBODY, gid: NOBODY } : ownUser;
  const box: Box = { codex: 'codex', home: join(folder, 'home'), folder, codexUser: user, gitUser: user };
  const secret = join(folder, 'bullpen.db');
  try {
    await chmod(folder, 0o711);
    await mkdir(box.home);
    await chown(box.home, user.uid, user.gid);
    await writeFile(secret, 'x', { mode: 0o000 });
    await proveIsolation(box, [secret]);
    await chmod(secret, 0o644);
    await assert.rejects(proveIsolation(box, [secret]), /reachable:.*bullpen\.db/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test('BULLPEN-531: every live process of the Codex user is found, whatever it calls itself', async () => {
  const proc = await mkdtemp(join(tmpdir(), 'leftover-proc-'));
  const cases: [string, string][] = [['11', 'State:\tS\nUid:\t1006\t1006\t1006\t1006'], ['12', 'State:\tZ\nUid:\t1006\t1006'], ['13', 'State:\tR\nUid:\t0\t0\t0\t0'], ['14', 'State:\tR\nUid:\t0\t1006\t0\t0'], ['self', 'Uid:\t1006']];
  try {
    for (const [pid, status] of cases) {
      await mkdir(join(proc, pid));
      await writeFile(join(proc, pid, 'status'), status);
    }
    await mkdir(join(proc, '15'));
    assert.deepEqual((await processesOf(1006, proc)).sort(), [11, 14]);
  } finally {
    await rm(proc, { recursive: true, force: true });
  }
});

test('BULLPEN-531: the sign-in itself never leaves in a change or a note', () => {
  const known = signInValues(JSON.stringify({ tokens: { refresh: 'opaque-value-with-no-shape-12345', id: 'short' } }));
  assert.deepEqual(known, ['opaque-value-with-no-shape-12345']);
  assert.equal(hasSecretShape('see opaque-value-with-no-shape-12345', known), true);
  assert.equal(hasSecretShape('see short', known), false);
  assert.throws(() => signInValues('{"refresh": private-token'), (error: Error) => !error.message.includes('private'));
});

test('command memory measurements are public numbers, so the command queue can be checked from outside', () => {
  const event = { id: 1, ts: '2026-12-27T23:59:00.000Z', actor: 'bullpen', kind: 'command_memory' as const, payload: { runId: 'r1', peakMiB: 900, waitedMs: 1200, command: 'npm test' } };
  assert.deepEqual(publicEvent(event as never)?.payload, { runId: 'r1', peakMiB: 900, waitedMs: 1200 });
});

test('BULLPEN-818, BULLPEN-862: a hand-over that failed is finished later without repeating the work, the note or the release', async () => {
  const cases: [string, 'comment' | 'release', Outcome, string[]][] = [
    ['note refused', 'comment', { kind: 'note', text: 'found it' }, ['comment', 'release']],
    ['release after the note refused', 'release', { kind: 'note', text: 'found it' }, ['comment', 'release']],
    ['release after the push refused', 'release', { kind: 'branch', branch: 'chatgpt/x-1' }, ['release']],
    ['release with nothing to show refused', 'release', { kind: 'nothing' }, ['release']],
  ];
  for (const [name, failing, outcome, expected] of cases) {
    const pushed = outcome.kind === 'branch' ? [outcome.branch] : [];
    const { deps, calls } = fakeQueue([ticket('X-1')]);
    const logged: unknown[] = [];
    const log = (event: Record<string, unknown>): void => void logged.push([event['event'], event['ticketId'], event['why']]);
    const working = deps.workbench[failing];
    deps.workbench[failing] = async () => Promise.reject(new Error(`${failing} refused`));
    const first = await nextClaim(deps, new Set());
    assert.ok(first, name);
    await assert.rejects(first.handBack(outcome), /refused/, name);
    const restarted = { ...deps, attempts: sqliteAttempts(deps.db), branchExists: async (_p: string, branch: string) => pushed.includes(branch) };
    assert.equal(await nextClaim(restarted, new Set()), undefined, `${name}: not worked again`);
    await handOverSaved(restarted, log);
    assert.deepEqual(logged, [['failed', 'X-1', `${failing} refused`]], `${name}: a second failure is logged`);
    Object.assign(deps.workbench, { [failing]: working });
    await handOverSaved(restarted, log);
    await handOverSaved(restarted, log);
    assert.deepEqual(calls.map(([call]) => call), expected, `${name}: each step went through once`);
    assert.match(JSON.stringify(calls.at(-1)), outcome.kind === 'branch' ? /independent review of origin\/chatgpt\/x-1/ : /"cause":"verification"/, name);
    assert.equal(await nextClaim(restarted, new Set()), undefined, `${name}: finished`);
  }
});

test('BULLPEN-862: a saved result waits while its ticket is held, and is handed over when the hold ends', async () => {
  const { deps, calls } = fakeQueue([ticket('X-1')]);
  const until = new Date(FRIDAY_NOON.getTime() + 60_000);
  deps.attempts.saveResult('X-1', { kind: 'note', text: 'found it' }, FRIDAY_NOON);
  upsertHold(deps.db, { ticket: 'X-1', reason: 'wait', setBy: 'kevin', setAt: FRIDAY_NOON.toISOString(), untilIso: until.toISOString() });
  await handOverSaved(deps, () => undefined);
  assert.equal(calls.length, 0);
  await handOverSaved({ ...deps, now: () => until }, () => undefined);
  assert.deepEqual(calls.map(([call]) => call), ['comment', 'release']);
});

test('BULLPEN-862: saved results are handed over even when the meter is unreadable, but not while switched off', async () => {
  for (const [stopped, expected] of [[undefined, 1], ['switched off', 0]] as const) {
    const { deps } = fakeTick([], async () => ({ kind: 'nothing' }));
    let handOvers = 0;
    const meter = async (): Promise<Reading> => Promise.reject(new Error('usage meter closed without an answer'));
    await tick({ ...deps, meter, halted: () => stopped, handOverSaved: async () => void (handOvers += 1) });
    assert.equal(handOvers, expected, String(stopped));
  }
});

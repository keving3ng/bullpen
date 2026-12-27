import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { parseReading } from './meter.js';
import { nextClaim, type QueueDeps } from './queue.js';
import { decide, type Reading } from './rule.js';
import { proveIsolation, writeHome, type Box } from './sandbox.js';
import { publish } from './work.js';
import { tick, type Claim, type Outcome, type TickDeps } from './tick.js';

const RESET = Date.parse('2027-01-03T00:27:00-05:00') / 1000;
const FRIDAY_NOON = new Date('2027-01-01T12:00:00-05:00');
const reading = (over: Partial<Reading> = {}): Reading => ({
  weekUsed: 35, windowUsed: 0, weekResetsAt: RESET, usageAllowed: true, hasCredits: false, ...over,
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
  assert.throws(() => parseReading({ rateLimits: { primary: {} } }), /window/, 'unreadable meter');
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
    meter: async () => readings.shift() ?? reading({ weekUsed: 90 }),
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

test('BULLPEN-531: a limit or login failure records one line, hands the ticket back and stops', async () => {
  const { deps, handed, events } = fakeTick([reading()], async () => {
    throw new Error('sign-in expired');
  });
  await tick(deps);
  assert.deepEqual(handed, [{ kind: 'stopped', why: 'sign-in expired' }]);
  assert.deepEqual(events, ['start', 'failed']);
});

function ticket(id: string, over: Partial<WorkbenchTicket> = {}): WorkbenchTicket {
  return {
    id, projectId: 'bullpen', title: 't', description: 'd', acceptance: 'a', status: 'ready', version: 1,
    labels: ['chatgpt-ok'], priority: 2, createdBy: 'claude-mac', createdByAuthenticated: true, ...over,
  };
}

function fakeQueue(tickets: WorkbenchTicket[], pushed: string[] = []): { deps: QueueDeps; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const workbench = {
    listReady: async () => tickets,
    claim: async (id: string) => ({ claimToken: 'token', ticket: ticket(id) }),
    release: async (...args: unknown[]) => void calls.push(['release', ...args]),
    comment: async (...args: unknown[]) => void calls.push(['comment', ...args]),
  } as Partial<WorkbenchClient> as WorkbenchClient;
  const deps = { workbench, projects: ['bullpen'], now: () => FRIDAY_NOON, branchExists: async (_p: string, b: string) => pushed.includes(b) };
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
  ];
  const { deps } = fakeQueue([...refused, ticket('X-7')], ['chatgpt/x-6']);
  const claim = await nextClaim(deps, new Set());
  assert.equal(claim?.job.ticketId, 'X-7');
});

test('BULLPEN-531: a branch is handed to tests and review, never merged or completed', async () => {
  const { deps, calls } = fakeQueue([ticket('X-1')]);
  const claim = await nextClaim(deps, new Set());
  await claim?.handBack({ kind: 'branch', branch: 'chatgpt/x-1' });
  assert.equal(calls.length, 1);
  assert.match(JSON.stringify(calls[0]), /independent review of origin\/chatgpt\/x-1.*"owner":"agent"/);
});

async function pushCase(name: string, path: string, content: string, refusal: RegExp | undefined): Promise<void> {
  const job = { ticketId: 'X-1', projectId: 'bullpen', prompt: 'p', writes: true };
  const folder = await mkdtemp(join(tmpdir(), 'leftover-push-'));
  const [remote, tree, gitDir] = [join(folder, 'remote.git'), join(folder, 'tree'), join(folder, 'trusted.git')];
  const git = (...args: string[]): string => execFileSync('git', args, { encoding: 'utf8' });
  try {
    git('init', '--quiet', '--bare', remote);
    git('clone', '--quiet', remote, tree);
    await cp(join(tree, '.git'), gitDir, { recursive: true });
    await mkdir(dirname(join(tree, path)), { recursive: true });
    await writeFile(join(tree, path), content);
    if (refusal === undefined) await publish(tree, gitDir, job);
    else await assert.rejects(publish(tree, gitDir, job), refusal, name);
    assert.equal(git('--git-dir', remote, 'branch', '--list').includes('chatgpt/x-1'), refusal === undefined, name);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test('BULLPEN-531: only a clean change is pushed, to its own branch', async () => {
  const cases: [string, string, string, RegExp | undefined][] = [
    ['clean', 'src.txt', 'hello', undefined],
    ['CI edit', '.github/workflows/x.yml', 'on: push', /edits CI/],
    ['nested repository', 'sub/.git/config', '[core]', /nested repository/],
    ['secret hidden as binary', 'a.bin', `\0ghp_${'b'.repeat(36)}`, /secret-shaped/],
  ];
  for (const [name, path, content, refusal] of cases) await pushCase(name, path, content, refusal);
});

const CODEX = join(homedir(), '.codex/packages/standalone/current/bin/codex');
const hasMacCodex = process.platform === 'darwin' && existsSync(CODEX);

async function sandboxHoldsAndALooseProfileIsCaught(): Promise<void> {
  const folder = realpathSync(await mkdtemp(join(tmpdir(), 'leftover-')));
  const codexRelease = dirname(dirname(realpathSync(CODEX)));
  const box: Box = {
    codex: join(codexRelease, 'bin', 'codex'), codexRelease, node: process.execPath, realHome: homedir(),
    home: join(folder, 'home'), tmp: join(folder, 'tmp'),
  };
  const tree = join(folder, 'tree');
  try {
    await mkdir(join(tree, '.git'), { recursive: true });
    await writeHome(box);
    await proveIsolation(box, tree);
    const config = await readFile(join(box.home, 'config.toml'), 'utf8');
    await writeFile(join(box.home, 'config.toml'), config.replace('":root" = "deny"', '":root" = "read"'));
    await assert.rejects(proveIsolation(box, tree), /reachable/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

if (hasMacCodex) test('BULLPEN-531: the real sandbox reaches nothing outside the job folder', sandboxHoldsAndALooseProfileIsCaught);

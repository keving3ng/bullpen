import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCoordExec } from './coord-exec.js';
import { createGitRunner } from './git.js';
import type { SeedBundle, SeedInput } from './guarded-push.js';
import { containerJob } from './reporter/remote-attempt.js';
import {
  BLOCKED_RESULT, COORD_USER, DONE_RESULT, KILL_COMMAND, TICKET_ID, QUEUE_DISPATCH, asCommand, dispatchAndWait, makeHarness,
} from './supervisor-harness.test.js';
import type { Harness } from './supervisor-harness.test.js';

const BASE = 1101;
const SLOT_COUNT = 16;
const SIXTEEN_RUNS = { daytime: SLOT_COUNT, sprint: SLOT_COUNT };

function slotHarness(options: Partial<Parameters<typeof makeHarness>[0]> = {}): Harness {
  return makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, overpourDeploy: { kind: 'push' }, coordUser: COORD_USER, coordSlotUidBase: BASE, runLimits: SIXTEEN_RUNS, ...options });
}

function insertRun(h: Harness, id: string, status: string, slotUid: number | null): void {
  h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, launcher_target, slot_uid) VALUES (?, 'second', ?, 0, ?, '2026-12-01T11:00:00Z', 'beckwith', ?)")
    .run(id, `HELD-${id}`, status, slotUid);
}

test('BULLPEN-717: a run takes the lowest slot user that no unfinished run holds', async () => {
  const cases: [string, [string, number | null][], number][] = [
    ['nothing held', [], 1101],
    ['running (also a resuming or container-waiting run) and awaiting deploy hold theirs', [['running', 1101], ['awaiting_deploy', 1102]], 1103],
    ['an ended run frees its slot', [['ended', 1101], ['interrupted', 1102], ['running', 1103]], 1101],
    ['a run from before the upgrade holds no slot', [['running', null]], 1101],
  ];
  for (const [name, rows, expected] of cases) {
    const h = slotHarness();
    rows.forEach(([status, uid], index) => insertRun(h, `held-${index}`, status, uid));
    const runId = await dispatchAndWait(h);
    assert.deepEqual(h.spawns[0]?.user, { uid: expected, gid: COORD_USER.gid }, name);
    assert.equal(h.runRow(runId)?.['slot_uid'], expected, name);
    assert.equal(h.spawns[0]?.cwd, join(h.dataDir, 'work', `overpour--${TICKET_ID}`, 'overpour'), name);
    assert.equal(h.spawns[0]?.env['TMPDIR'], join(h.dataDir, 'run', runId, 'tmp'), name);
    assert.equal(existsSync(join(h.dataDir, 'work', `overpour--${TICKET_ID}`)), false, name);
  }
});

test('BULLPEN-717: dependencies are copied and rebuilt as the run’s slot user', async () => {
  const ran: [number, string][] = [];
  const h = slotHarness({
    slotRunners: (user) => ({
      git: createGitRunner(),
      exec: async (args) => {
        ran.push([user.uid, asCommand(args)]);
        return { code: 0, stdout: '', stderr: '' };
      },
    }),
    git: createGitRunner(),
    seed: seedFrom(originRepo().bundle),
    depsReadier: async (input) => {
      await input.runExec?.(['install-dependencies'], input.worktreeDir);
      return { outcome: 'hit' };
    },
  });
  await dispatchAndWait(h);
  assert.deepEqual(ran.filter(([, command]) => command === 'install-dependencies'), [[1101, 'install-dependencies']]);
});

test('BULLPEN-717: the run’s host temp dir is not sent to a container', () => {
  const job = containerJob(['-p', 'work'], { TMPDIR: '/data/run/run-1/tmp', WORKBENCH_TASK_ID: TICKET_ID });
  assert.deepEqual(Object.keys({ ...job.env, ...job.secretEnv }), ['WORKBENCH_TASK_ID']);
});

test('BULLPEN-717: with no slot base set, a run is the coordinator user in the project clone as before', async () => {
  const h = makeHarness({ fixture: 'stream-ok.jsonl', result: DONE_RESULT, overpourDeploy: { kind: 'push' }, coordUser: COORD_USER });
  const runId = await dispatchAndWait(h);
  assert.deepEqual(h.spawns[0]?.user, COORD_USER);
  assert.equal(h.runRow(runId)?.['slot_uid'], null);
  assert.equal(h.spawns[0]?.cwd, join(h.dataDir, 'repos', `overpour--${TICKET_ID}`, 'overpour'));
});

test('BULLPEN-717: dispatch is refused as repo_busy when every slot is held', async () => {
  const h = slotHarness();
  for (let index = 0; index < SLOT_COUNT; index += 1) insertRun(h, `held-${index}`, 'running', BASE + index);
  const guard = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  assert.deepEqual(guard, { ok: false, reason: 'repo_busy' });
  assert.match(JSON.stringify(h.events().filter((event) => event.kind === 'refused')), /every coordinator slot user is held/);
  assert.equal(h.spawns.length, 0);
});

test('BULLPEN-717: a run is refused when its slot user cannot be killed first', async () => {
  const h = slotHarness({
    slotRunners: () => ({
      git: createGitRunner(),
      exec: async (args) => (asCommand(args) === KILL_COMMAND ? { code: 1, stdout: '', stderr: 'not permitted' } : { code: 0, stdout: '', stderr: '' }),
    }),
  });
  await dispatchAndWait(h);
  assert.equal(h.spawns.length, 0);
  assert.match(JSON.stringify(h.events()), /could not stop every process of the slot user 1101 before the run: not permitted/);
});

test('BULLPEN-717: a failed temporary file cleanup is logged and the run still starts and ends', async () => {
  const h = slotHarness({ rootExec: async () => ({ code: 1, stdout: '', stderr: '/tmp/left: busy' }) });
  const runId = await dispatchAndWait(h);
  assert.equal(h.spawns.length, 1);
  assert.equal(h.runRow(runId)?.['status'], 'done');
  assert.match(JSON.stringify(h.events()), /slot 1101 temporary file cleanup failed: \/tmp\/left: busy/);
});

test('BULLPEN-717: temporary files are cleared as root only for a configured slot uid', async () => {
  const h = slotHarness();
  insertRun(h, 'outside', 'running', 5000);
  insertRun(h, 'inside', 'running', BASE);
  await h.sup.reconcileOnStartup();
  const cleared = new Set(h.rootCalls.map((args) => args[args.indexOf('-user') + 1]));
  assert.deepEqual([...cleared], [String(BASE)]);
});

test('BULLPEN-717: three runs at once are three different users', async () => {
  const gate = join(mkdtempSync(join(tmpdir(), 'bullpen-slot-gate-')), 'open');
  const h = slotHarness({ holdUntil: gate });
  const targets = [['overpour', TICKET_ID], ['second', 'POUR-8'], ['overpour', 'POUR-9']] as const;
  const guards = [];
  for (const [project, ticket] of targets) guards.push(await h.sup.dispatch({ project, ticket, directiveId: 0, ...QUEUE_DISPATCH }));
  writeFileSync(gate, '');
  await Promise.all(guards.map((guard) => h.sup.whenIdle(guard.runId ?? '')));
  assert.deepEqual(h.spawns.map((spawned) => spawned.user?.uid).sort(), [1101, 1102, 1103]);
});

test('BULLPEN-717: at boot every slot user is killed, and a run from before the upgrade is cleaned as the coordinator user in its old folder', async () => {
  const slotGit: string[] = [];
  const slotKills: number[] = [];
  const h = slotHarness({
    slotRunners: (user) => ({
      git: async (args) => {
        slotGit.push(args.join(' '));
        return { code: 0, stdout: '', stderr: '' };
      },
      exec: async (args) => {
        if (asCommand(args) === KILL_COMMAND) slotKills.push(user.uid);
        return { code: 0, stdout: '', stderr: '' };
      },
    }),
  });
  const workDir = join(h.dataDir, 'repos', `overpour--${TICKET_ID}`);
  mkdirSync(join(workDir, 'overpour'), { recursive: true });
  h.db.prepare("INSERT INTO runs (id, project, ticket, directive, status, worktree, started_at) VALUES ('old', 'overpour', ?, 0, 'running', ?, '2026-12-01T11:00:00Z')").run(TICKET_ID, workDir);
  await h.sup.reconcileOnStartup();
  assert.deepEqual([...new Set(slotKills)], Array.from({ length: SLOT_COUNT }, (_, index) => BASE + index));
  assert.deepEqual(slotGit, []);
  assert.equal(existsSync(workDir), false);
});

const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

function originRepo(): { dir: string; bundle: string } {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-slot-origin-'));
  const dir = join(root, 'origin');
  const bundle = join(root, 'main.bundle');
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, env: { ...process.env, ...IDENTITY }, encoding: 'utf8' });
  git('init', '--quiet', '--initial-branch=main', dir);
  writeFileSync(join(dir, 'README.md'), 'readme\n');
  git('-C', dir, 'add', '-A');
  git('-C', dir, 'commit', '--quiet', '-m', 'seed');
  git('-C', dir, 'bundle', 'create', '--quiet', bundle, 'refs/heads/main');
  return { dir, bundle };
}

function seedFrom(bundle: string): (input: SeedInput) => Promise<SeedBundle> {
  return async (input) => {
    const dir = mkdtempSync(join(input.checkParentDir, 'seed-'));
    execFileSync('cp', [bundle, join(dir, 'main.bundle')]);
    return { dir, bundlePath: join(dir, 'main.bundle'), commit: 'a'.repeat(40) };
  };
}

test('BULLPEN-717: a slot run’s unpushed work is saved as a bundle in the root-only folder, and its work folder is removed', async () => {
  const origin = originRepo();
  const h = slotHarness({
    result: BLOCKED_RESULT,
    seed: seedFrom(origin.bundle),
    git: createGitRunner(),
    slotRunners: () => ({ git: createGitRunner(), exec: async (args, cwd) => (asCommand(args) === KILL_COMMAND ? { code: 0, stdout: '', stderr: '' } : createCoordExec(undefined)(args, cwd)) }),
    worktreeFiles: { 'draft.txt': Buffer.from('unpushed draft\n') },
  });
  const runId = await dispatchAndWait(h);
  const bundle = join(h.dataDir, 'saved-work', `${TICKET_ID}-${runId}.bundle`);
  const saved = h.events().find((event) => (event.payload as { stage?: unknown }).stage === 'unpushed_saved');
  assert.equal((saved?.payload as { bundle?: unknown }).bundle, bundle);
  execFileSync('git', ['-C', origin.dir, 'fetch', '--quiet', bundle, `refs/heads/bullpen-saved/${TICKET_ID}-${runId}:refs/heads/recovered`]);
  assert.equal(execFileSync('git', ['-C', origin.dir, 'show', 'recovered:draft.txt'], { encoding: 'utf8' }), 'unpushed draft\n');
  assert.equal(existsSync(join(h.dataDir, 'work', `overpour--${TICKET_ID}`)), false);
});

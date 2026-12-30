import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CoordUser } from '../config.js';
import { realFsOps } from '../fs-ops.js';
import { prepareDataDirs } from '../isolation.js';
import { linuxOnly } from '../linux-only.js';
import { sharedAreaFor } from '../memory/areas.js';
import { createCoordExec } from './coord-exec.js';
import { createGitRunner } from './git.js';
import type { SeedBundle, SeedInput } from './guarded-push.js';
import { buildWorkspace } from './reporter/container-files.js';
import { DONE_RESULT, QUEUE_DISPATCH, TICKET_ID, makeHarness, waitFor } from './supervisor-harness.test.js';

const COORD: CoordUser = { uid: 61_001, gid: 61_001 };
const SLOT_BASE = 61_101;
const RUN_MS = 4_000;

const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

function seedSource(): (input: SeedInput) => Promise<SeedBundle> {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-slot-seed-'));
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, env: { ...process.env, ...IDENTITY }, encoding: 'utf8' });
  git('init', '--quiet', '--initial-branch=main', 'origin');
  writeFileSync(join(root, 'origin', 'README.md'), 'readme\n');
  git('-C', 'origin', 'add', '-A');
  git('-C', 'origin', 'commit', '--quiet', '-m', 'seed');
  return async (input) => {
    const dir = mkdtempSync(join(input.checkParentDir, 'seed-'));
    git('-C', 'origin', 'bundle', 'create', '--quiet', join(dir, 'main.bundle'), 'refs/heads/main');
    return { dir, bundlePath: join(dir, 'main.bundle'), commit: 'a'.repeat(40) };
  };
}

function succeeds(user: CoordUser, script: string): boolean {
  return spawnSync('sh', ['-c', script], { uid: user.uid, gid: user.gid, cwd: '/' }).status === 0;
}

test('BULLPEN-717: one slot run cannot reach another’s files or environment, and both can read and edit shared memory once it ends', linuxOnly('needs real users and /proc'), async (t) => {
  if (process.getuid?.() !== 0) {
    t.diagnostic('needs root to switch users: the Docker test stage runs it, a release test run as the coordinator cannot');
    return;
  }
  const h = makeHarness({
    fixture: 'stream-ok.jsonl', result: DONE_RESULT, overpourDeploy: { kind: 'push' }, runLimits: { daytime: 3, sprint: 3 }, delayMs: RUN_MS,
    coordUser: COORD, coordSlotUidBase: SLOT_BASE, realUsers: true, seed: seedSource(), git: createGitRunner({ user: COORD }),
  });
  assert.deepEqual(prepareDataDirs(h.dataDir, COORD, realFsOps, ['overpour', 'second'], undefined, undefined, true), []);
  const first = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  await waitFor(() => h.spawns.length === 1);
  const second = await h.sup.dispatch({ project: 'second', ticket: 'POUR-8', directiveId: 0, ...QUEUE_DISPATCH });
  await waitFor(() => h.spawns.length === 2);
  const [spawnedA, spawnedB] = h.spawns;
  const userA = spawnedA?.user ?? COORD;
  const userB = spawnedB?.user ?? COORD;
  assert.notEqual(userA.uid, userB.uid);
  const runDir = join(h.dataDir, 'run', first.runId ?? '');
  const workDir = join(h.dataDir, 'work', `overpour--${TICKET_ID}`);
  const clone = join(workDir, '.clones', 'overpour');
  const shared = sharedAreaFor(h.dataDir);

  const reads = [`ls '${runDir}'`, `cat '${join(runDir, 'keg-token')}'`, `ls '${workDir}'`, `ls '${clone}'`, `cat /proc/${spawnedA?.pid ?? 0}/environ`];
  for (const script of reads) {
    assert.equal(succeeds(userA, script), true, `the run itself: ${script}`);
    assert.equal(succeeds(userB, script), false, `the other run: ${script}`);
  }
  for (const script of [`touch '${join(h.dataDir, 'repos', 'x')}'`, `touch '${join(h.dataDir, 'repos', 'overpour', 'x')}'`, `touch '${join(clone, 'x')}'`, `touch '${join(workDir, 'x')}'`]) {
    assert.equal(succeeds(userB, script), false, `the other run: ${script}`);
  }

  assert.equal(succeeds(userA, `umask 077; mkdir '${shared}/sub' && echo from-a > '${shared}/a.md'`), true);
  assert.equal(succeeds(userB, `umask 077; echo from-b > '${shared}/b.md'`), true);
  const checkout = { repo: 'r', worktreeDir: spawnedB?.cwd ?? '', resultFile: '', noteDirs: { project: join(h.dataDir, 'none'), shared }, git: createGitRunner({ user: userB }), exec: createCoordExec(userB), user: userB, withRepoLock: async <T>(operation: () => Promise<T>): Promise<T> => operation() };
  assert.deepEqual((await buildWorkspace(checkout)).notes?.map((note) => note.name), ['b.md'], 'a note its running owner has not shared yet is left out');

  await Promise.all([h.sup.whenIdle(first.runId ?? ''), h.sup.whenIdle(second.runId ?? '')]);
  for (const user of [userA, userB, COORD]) {
    for (const name of ['a.md', 'b.md']) assert.equal(succeeds(user, `cat '${shared}/${name}' >/dev/null && echo more >> '${shared}/${name}'`), true, `uid ${user.uid} ${name}`);
  }
  assert.match(readFileSync(join(shared, 'a.md'), 'utf8'), /^from-a\n(more\n)+$/);
  assert.equal(existsSync(workDir), false);
  assert.equal(existsSync(runDir), false);
});

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { CoordUser } from '../config.js';
import { realFsOps } from '../fs-ops.js';
import { prepareDataDirs } from '../isolation.js';
import { linuxOnly } from '../linux-only.js';
import { sharedAreaFor } from '../memory/areas.js';
import { createCoordExec } from './coord-exec.js';
import { createGitRunner } from './git.js';
import type { SeedBundle, SeedInput } from './guarded-push.js';
import { buildWorkspace } from './reporter/container-files.js';
import { BLOCKED_RESULT, DONE_RESULT, QUEUE_DISPATCH, TICKET_ID, dispatchAndWait, makeHarness } from './supervisor-harness.test.js';
import type { Harness } from './supervisor-harness.test.js';

const COORD: CoordUser = { uid: 61_001, gid: 61_001 };
const SLOT_BASE = 61_101;
const SPAWN_POLL_MS = 10;
const DEEP_LEVELS = 3_000;
const MAKE_DEEP_TREE = `
const { mkdirSync } = require('node:fs');
const [top, levels] = process.argv.slice(1);
mkdirSync(top);
process.chdir(top);
for (let level = 0; level < Number(levels); level += 1) {
  mkdirSync('d');
  process.chdir('d');
}
`;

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

function rootHarness(options: Partial<Parameters<typeof makeHarness>[0]> = {}): Harness {
  const outsideSharedTemp = mkdtempSync('/srv/bullpen-slots-');
  chmodSync(outsideSharedTemp, 0o755);
  const earlierTmpdir = process.env['TMPDIR'];
  process.env['TMPDIR'] = outsideSharedTemp;
  const h = makeHarness({
    fixture: 'stream-ok.jsonl', result: DONE_RESULT, overpourDeploy: { kind: 'push' }, runLimits: { daytime: 3, sprint: 3 },
    coordUser: COORD, coordSlotUidBase: SLOT_BASE, realUsers: true, seed: seedSource(), git: createGitRunner({ user: COORD }), ...options,
  });
  if (earlierTmpdir === undefined) delete process.env['TMPDIR'];
  else process.env['TMPDIR'] = earlierTmpdir;
  assert.deepEqual(prepareDataDirs(h.dataDir, COORD, realFsOps, ['overpour', 'second'], undefined, undefined, true), []);
  return h;
}

function runGate(t: TestContext): { path: string; open: () => void } {
  const dir = mkdtempSync('/srv/bullpen-gate-');
  chmodSync(dir, 0o755);
  const path = join(dir, 'open');
  const open = (): void => writeFileSync(path, '');
  t.after(open);
  return { path, open };
}

async function spawned(h: Harness, count: number, signal: AbortSignal): Promise<void> {
  while (h.spawns.length < count) await setTimeout(SPAWN_POLL_MS, undefined, { signal });
}

function isRunning(pid: number): boolean {
  const stat = `/proc/${pid}/stat`;
  return existsSync(stat) && !/\) [ZX] /.test(readFileSync(stat, 'utf8'));
}

test('BULLPEN-717: what a slot user left running or in shared temp folders is gone before its next run, and again when that run ends', linuxOnly('needs real users and /proc'), async (t) => {
  if (process.getuid?.() !== 0) {
    t.diagnostic('needs root to switch users: the Docker test-root stage runs it, a release test run as the coordinator cannot');
    return;
  }
  const gate = runGate(t);
  const h = rootHarness({ holdUntil: gate.path });
  const slot = { uid: SLOT_BASE, gid: COORD.gid };
  const left = spawn('sleep', ['60'], { uid: slot.uid, gid: slot.gid, cwd: '/', detached: true, stdio: 'ignore' });
  const kept = join(h.dataDir, 'kept-note');
  writeFileSync(kept, 'kept\n');
  chownSync(kept, slot.uid, slot.gid);
  const planted = ['/tmp', '/var/tmp', '/dev/shm'].map((root) => join(root, `bullpen-left-${process.pid}`));
  for (const path of planted) assert.equal(succeeds(slot, `mkdir -p '${path}/sub' && echo x > '${path}/sub/file' && ln -s '${kept}' '${path}/link' && chmod 000 '${path}/sub'`), true, path);

  const run = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  await spawned(h, 1, t.signal);
  assert.equal(h.spawns[0]?.user?.uid, slot.uid);
  assert.equal(isRunning(left.pid ?? 0), false);
  for (const path of planted) assert.equal(existsSync(path), false, path);
  const during = `/tmp/bullpen-during-${process.pid}`;
  assert.equal(succeeds(slot, `echo x > '${during}'`), true);
  gate.open();

  await h.sup.whenIdle(run.runId ?? '');
  assert.equal(existsSync(during), false);
  assert.equal(lstatSync(kept).isFile(), true);
});

test('BULLPEN-717: temporary files arranged to jam the cleanup are still removed, and symlinks are not followed', linuxOnly('needs real users'), async (t) => {
  if (process.getuid?.() !== 0) {
    t.diagnostic('needs root to switch users: the Docker test-root stage runs it, a release test run as the coordinator cannot');
    return;
  }
  const h = rootHarness();
  const slot = { uid: SLOT_BASE, gid: COORD.gid };
  const outside = join(h.dataDir, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'kept'), 'kept\n');
  chownSync(outside, slot.uid, slot.gid);
  chownSync(join(outside, 'kept'), slot.uid, slot.gid);
  const top = `/tmp/bullpen-jam-${process.pid}`;
  const [badName, open, deep, links] = [`${top}-name`, `${top}-open`, `${top}-deep`, `${top}-links`];
  assert.equal(succeeds(slot, `mkdir '${badName}' && touch "${badName}/$(printf 'bad\\377name')"`), true);
  assert.equal(succeeds(slot, `mkdir -m 777 '${open}'`), true);
  assert.equal(succeeds({ uid: SLOT_BASE + 1, gid: COORD.gid }, `umask 077; mkdir '${open}/other' && touch '${open}/other/file'`), true);
  execFileSync(process.execPath, ['-e', MAKE_DEEP_TREE, deep, String(DEEP_LEVELS)], { uid: slot.uid, gid: slot.gid, cwd: '/' });
  assert.equal(succeeds(slot, `mkdir '${links}' && ln -s '${outside}' '${links}/dir' && ln -s '${outside}/kept' '${links}/file' && ln -s '${outside}' '${links}-top'`), true);

  await dispatchAndWait(h);
  for (const path of [badName, open, deep, links, `${links}-top`]) assert.equal(spawnSync('test', ['-e', path, '-o', '-L', path]).status, 1, path);
  assert.equal(readFileSync(join(outside, 'kept'), 'utf8'), 'kept\n');
  assert.doesNotMatch(JSON.stringify(h.events()), /temporary file cleanup failed/);
});

test('BULLPEN-717: at boot the coordinator user’s earlier memory notes become readable and writable by the group', linuxOnly('needs real users'), async (t) => {
  if (process.getuid?.() !== 0) {
    t.diagnostic('needs root to switch users: the Docker test-root stage runs it, a release test run as the coordinator cannot');
    return;
  }
  const h = rootHarness();
  const note = join(sharedAreaFor(h.dataDir), 'earlier.md');
  writeFileSync(note, 'earlier\n', { mode: 0o600 });
  chownSync(note, COORD.uid, COORD.gid);
  await h.sup.reconcileOnStartup();
  assert.equal(statSync(note).mode & 0o660, 0o660);
});

test('BULLPEN-717: a work folder kept at run end, or found before a run, ends up root-owned and closed', linuxOnly('needs real users'), async (t) => {
  if (process.getuid?.() !== 0) {
    t.diagnostic('needs root to switch users: the Docker test-root stage runs it, a release test run as the coordinator cannot');
    return;
  }
  const cases: [string, Partial<Parameters<typeof makeHarness>[0]>, boolean][] = [
    ['kept because its unsaved files could not be bundled', { result: BLOCKED_RESULT, worktreeFiles: { 'credentials.json': Buffer.from('{}\n') } }, false],
    ['found before the run', {}, true],
  ];
  for (const [name, options, isPlanted] of cases) {
    const h = rootHarness(options);
    const workDir = join(h.dataDir, 'work', `overpour--${TICKET_ID}`);
    if (isPlanted) {
      mkdirSync(workDir, { mode: 0o750 });
      chownSync(workDir, SLOT_BASE, COORD.gid);
    }
    const runId = await dispatchAndWait(h);
    const keptAt = statSync(`${workDir}.kept-${runId}`);
    assert.deepEqual([keptAt.uid, keptAt.mode & 0o777], [0, 0o700], name);
  }
});

test('BULLPEN-717: one slot run cannot reach another’s files or environment, and both can read and edit shared memory once it ends', linuxOnly('needs real users and /proc'), async (t) => {
  if (process.getuid?.() !== 0) {
    t.diagnostic('needs root to switch users: the Docker test-root stage runs it, a release test run as the coordinator cannot');
    return;
  }
  const gate = runGate(t);
  const h = rootHarness({ holdUntil: gate.path });
  const first = await h.sup.dispatch({ project: 'overpour', ticket: TICKET_ID, directiveId: 0, ...QUEUE_DISPATCH });
  await spawned(h, 1, t.signal);
  const second = await h.sup.dispatch({ project: 'second', ticket: 'POUR-8', directiveId: 0, ...QUEUE_DISPATCH });
  await spawned(h, 2, t.signal);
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

  gate.open();
  await Promise.all([h.sup.whenIdle(first.runId ?? ''), h.sup.whenIdle(second.runId ?? '')]);
  for (const user of [userA, userB, COORD]) {
    for (const name of ['a.md', 'b.md']) assert.equal(succeeds(user, `cat '${shared}/${name}' >/dev/null && echo more >> '${shared}/${name}'`), true, `uid ${user.uid} ${name}`);
  }
  assert.match(readFileSync(join(shared, 'a.md'), 'utf8'), /^from-a\n(more\n)+$/);
  assert.equal(existsSync(workDir), false);
  assert.equal(existsSync(runDir), false);
});

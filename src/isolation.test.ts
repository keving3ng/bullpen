import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { realFsOps } from './fs-ops.js';
import type { FsOps } from './fs-ops.js';
import {
  assertNoCriticalLayoutProblems, decideIsolationAtStartup, hardenProcess, prepareDataDirs, warnIfIsolationDisabled,
} from './isolation.js';
import { openDatabase } from './store/db.js';
import { listEvents } from './store/events.js';
import { Redactor } from './store/redact.js';

interface Chown {
  path: string;
  uid: number;
  gid: number;
}

function fsRecordingChowns(chowns: Chown[]): FsOps {
  return { ...realFsOps, chown: (path, uid, gid) => chowns.push({ path, uid, gid }) };
}

const mode = (path: string): number => statSync(path).mode & 0o777;

test('with isolation, coord dirs are created and chowned to coord, root-only paths to root', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-iso-'));
  writeFileSync(join(dataDir, 'bullpen.db'), '');
  mkdirSync(join(dataDir, 'claude-leon'), { mode: 0o755 });
  const chowns: Chown[] = [];
  const problems = prepareDataDirs(dataDir, { uid: 1001, gid: 1002 }, fsRecordingChowns(chowns), []);
  assert.deepEqual(problems, []);
  const owner = (path: string): Chown | undefined => chowns.find((c) => c.path === path);
  assert.equal(existsSync(join(dataDir, 'coord-home', '.claude')), false, 'root must not create paths inside coord-owned trees');
  assert.equal(existsSync(join(dataDir, 'coord-home')), false, 'no shared coordinator HOME');
  for (const dir of ['repos']) {
    assert.deepEqual(owner(join(dataDir, dir)), { path: join(dataDir, dir), uid: 1001, gid: 1002 }, dir);
    assert.equal(mode(join(dataDir, dir)), 0o700, dir);
  }
  for (const path of [dataDir, join(dataDir, 'run'), join(dataDir, 'bullpen.db'), join(dataDir, 'claude-leon')]) {
    assert.deepEqual(owner(path), { path, uid: 0, gid: 0 }, path);
  }
  assert.equal(owner(join(dataDir, 'bullpen.db-wal')), undefined, 'missing files are skipped');
  assert.equal(mode(dataDir), 0o711);
  assert.equal(mode(join(dataDir, 'run')), 0o711);
  assert.equal(mode(join(dataDir, 'claude-leon')), 0o700);
});

test('without isolation, the dirs exist with the same modes and nothing is chowned', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-iso-'));
  const chowns: Chown[] = [];
  assert.deepEqual(prepareDataDirs(dataDir, undefined, fsRecordingChowns(chowns), []), []);
  assert.deepEqual(chowns, []);
  assert.equal(mode(join(dataDir, 'run')), 0o711);
  assert.equal(mode(join(dataDir, 'repos')), 0o700);
});

test('a symlink planted at any layout path is refused: target mode and owner untouched, problem reported', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-iso-'));
  const outside = mkdtempSync(join(tmpdir(), 'bullpen-outside-'));
  const fileTarget = join(outside, 'precious-file');
  writeFileSync(fileTarget, 'x', { mode: 0o644 });
  const dirTarget = join(outside, 'precious-dir');
  mkdirSync(dirTarget, { mode: 0o755 });
  // BULLPEN-110: create modes are masked by the umask; set them exactly so "untouched" is checked under umask 077 too.
  chmodSync(fileTarget, 0o644);
  chmodSync(dirTarget, 0o755);
  const planted = {
    repos: fileTarget,
    run: dirTarget,
    'claude-leon': dirTarget,
    'bullpen.db': fileTarget,
    'bullpen.db-wal': fileTarget,
  };
  for (const [name, target] of Object.entries(planted)) symlinkSync(target, join(dataDir, name));
  const chowns: Chown[] = [];
  const problems = prepareDataDirs(dataDir, { uid: 1001, gid: 1002 }, fsRecordingChowns(chowns), []);
  for (const name of Object.keys(planted)) {
    const path = join(dataDir, name);
    assert.ok(problems.some((problem) => problem.path === path && problem.message.includes('symlink')), `no problem for ${name}`);
    assert.equal(lstatSync(path).isSymbolicLink(), true, `${name} was replaced`);
    assert.equal(chowns.some((c) => c.path === path), false, `${name} was chowned`);
  }
  assert.equal(mode(fileTarget), 0o644);
  assert.equal(mode(dirTarget), 0o755);
  assert.equal(existsSync(join(dirTarget, '.claude')), false);
});

test('a layout path of the wrong type is refused', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-iso-'));
  writeFileSync(join(dataDir, 'repos'), 'not a dir', { mode: 0o644 });
  chmodSync(join(dataDir, 'repos'), 0o644); // BULLPEN-110: exact mode regardless of the umask.
  const problems = prepareDataDirs(dataDir, { uid: 1001, gid: 1002 }, fsRecordingChowns([]), []);
  assert.ok(problems.some((problem) => problem.path === join(dataDir, 'repos') && problem.message.includes('file')));
  assert.equal(mode(join(dataDir, 'repos')), 0o644);
});

test('warnIfIsolationDisabled logs one isolation_disabled event only when no coord user is configured', () => {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  warnIfIsolationDisabled(db, redactor, { uid: 1001, gid: 1001 });
  assert.deepEqual(listEvents(db, 0, 10), []);
  warnIfIsolationDisabled(db, redactor, undefined);
  const events = listEvents(db, 0, 10);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, 'isolation_disabled');
  assert.equal(events[0]?.actor, 'bullpen');
});

test('startup refuses root without a coord user unless BULLPEN_ALLOW_UNISOLATED is set', () => {
  const root = (): number => 0;
  const refused = decideIsolationAtStartup({ getuid: root, coordUser: undefined, allowUnisolated: false });
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? '' : refused.reason, /BULLPEN_COORD_UID/);
  const allowed = decideIsolationAtStartup({ getuid: root, coordUser: undefined, allowUnisolated: true });
  assert.equal(allowed.ok, true);
  assert.match(allowed.ok ? allowed.warning ?? '' : '', /isolation_disabled/);
  const devUser = decideIsolationAtStartup({ getuid: () => 501, coordUser: undefined, allowUnisolated: false });
  assert.equal(devUser.ok, true);
  assert.match(devUser.ok ? devUser.warning ?? '' : '', /isolation_disabled/);
  const isolated = decideIsolationAtStartup({ getuid: root, coordUser: { uid: 1001, gid: 1001 }, allowUnisolated: false });
  assert.deepEqual(isolated, { ok: true, warning: undefined });
});

test('critical layout problems (data dir, run dir, DB files) fail boot; others do not', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-iso-'));
  const outside = mkdtempSync(join(tmpdir(), 'bullpen-outside-'));
  symlinkSync(outside, join(dataDir, 'repos'));
  const soft = prepareDataDirs(dataDir, undefined, fsRecordingChowns([]), []);
  assert.equal(soft.length, 1);
  assert.doesNotThrow(() => assertNoCriticalLayoutProblems(soft));
  for (const name of ['run', 'bullpen.db']) {
    const dir = mkdtempSync(join(tmpdir(), 'bullpen-iso-'));
    symlinkSync(outside, join(dir, name));
    const problems = prepareDataDirs(dir, undefined, fsRecordingChowns([]), []);
    assert.throws(() => assertNoCriticalLayoutProblems(problems), new RegExp(name));
  }
});

test('layout creates areas with modes and owners, refuses symlink', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-iso-'));
  const chowns: Chown[] = [];
  const problems = prepareDataDirs(dataDir, { uid: 1001, gid: 1002 }, fsRecordingChowns(chowns), ['overpour', 'vivisualizer']);
  assert.deepEqual(problems, []);
  const owner = (path: string): Chown | undefined => chowns.find((c) => c.path === path);
  const expected: Array<[string, number, number]> = [
    ['memory', 0o711, 0],
    ['memory/leon', 0o700, 0],
    ['memory/projects', 0o711, 0],
    ['memory/projects/overpour', 0o700, 1001],
    ['memory/projects/vivisualizer', 0o700, 1001],
    ['memory/shared', 0o700, 1001],
  ];
  for (const [relative, expectedMode, uid] of expected) {
    const path = join(dataDir, relative);
    assert.equal(mode(path), expectedMode, relative);
    assert.deepEqual(owner(path), { path, uid, gid: uid === 0 ? 0 : 1002 }, relative);
  }

  // A symlink planted at `memory` is refused and nothing is created or changed through it.
  const planted = mkdtempSync(join(tmpdir(), 'bullpen-iso-'));
  const outside = mkdtempSync(join(tmpdir(), 'bullpen-outside-'));
  symlinkSync(outside, join(planted, 'memory'));
  const plantedChowns: Chown[] = [];
  const refused = prepareDataDirs(planted, { uid: 1001, gid: 1002 }, fsRecordingChowns(plantedChowns), ['overpour']);
  assert.ok(refused.some((problem) => problem.path === join(planted, 'memory') && problem.message.includes('symlink')));
  assert.ok(refused.every((problem) => !problem.critical));
  assert.equal(lstatSync(join(planted, 'memory')).isSymbolicLink(), true);
  assert.deepEqual(readdirSync(outside), [], 'nothing created through the symlink');
  assert.equal(mode(outside), 0o700);
  assert.equal(plantedChowns.some((c) => c.path.startsWith(join(planted, 'memory'))), false);

  // A symlinked coord area is refused too; its target is untouched.
  const areaLink = mkdtempSync(join(tmpdir(), 'bullpen-iso-'));
  mkdirSync(join(areaLink, 'memory', 'projects'), { recursive: true });
  const target = mkdtempSync(join(tmpdir(), 'bullpen-outside-'));
  chmodSync(target, 0o755);
  symlinkSync(target, join(areaLink, 'memory', 'shared'));
  const areaChowns: Chown[] = [];
  const areaProblems = prepareDataDirs(areaLink, { uid: 1001, gid: 1002 }, fsRecordingChowns(areaChowns), []);
  assert.ok(areaProblems.some((problem) => problem.path === join(areaLink, 'memory', 'shared') && problem.message.includes('symlink')));
  assert.equal(mode(target), 0o755);
  assert.equal(areaChowns.some((c) => c.path === join(areaLink, 'memory', 'shared')), false);
});

test('a project name that cannot name a directory gets no memory area', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-iso-'));
  const problems = prepareDataDirs(dataDir, undefined, fsRecordingChowns([]), ['../escape', 'ok-project', 'kgeng.dev', '..', 'Upper']);
  assert.equal(problems.length, 3);
  assert.match(problems[0]?.message ?? '', /cannot name a directory/);
  assert.equal(existsSync(join(dataDir, 'memory', 'escape')), false);
  assert.equal(existsSync(join(dataDir, 'escape')), false);
  assert.equal(mode(join(dataDir, 'memory', 'projects', 'ok-project')), 0o700);
  assert.equal(mode(join(dataDir, 'memory', 'projects', 'kgeng.dev')), 0o700);
  assert.equal(existsSync(join(dataDir, 'memory', 'projects', 'Upper')), false);
});

test('hardenProcess sets a 077 umask', () => {
  const masks: number[] = [];
  hardenProcess({ umask: (mask: number) => masks.push(mask) });
  assert.deepEqual(masks, [0o077]);
});

test('BULLPEN-62: the guarded user owns guarded-repos and its memory areas (0700); coord owns its own; neither owns the other\'s', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-iso-'));
  const chowns: Chown[] = [];
  const coord = { uid: 1001, gid: 1001 };
  const guarded = { uid: 1002, gid: 1002 };
  const problems = prepareDataDirs(dataDir, coord, fsRecordingChowns(chowns), ['overpour', 'infra'], { user: guarded, projectNames: ['infra'] });
  assert.deepEqual(problems, []);
  const owner = (path: string): Chown | undefined => chowns.filter((c) => c.path === path).at(-1);
  const guardedPaths = [join(dataDir, 'guarded-repos'), join(dataDir, 'memory', 'guarded-projects', 'infra'), join(dataDir, 'memory', 'guarded-shared')];
  const coordPaths = [join(dataDir, 'repos'), join(dataDir, 'memory', 'projects', 'overpour'), join(dataDir, 'memory', 'shared')];
  for (const path of guardedPaths) {
    assert.deepEqual(owner(path), { path, ...guarded }, path);
    assert.equal(mode(path), 0o700, path);
  }
  for (const path of coordPaths) {
    assert.deepEqual(owner(path), { path, ...coord }, path);
    assert.equal(mode(path), 0o700, path);
  }
  // The guarded project has no area coord can write, and the guarded parents are root's.
  assert.equal(existsSync(join(dataDir, 'memory', 'projects', 'infra')), false);
  assert.deepEqual(owner(join(dataDir, 'memory', 'guarded-projects')), { path: join(dataDir, 'memory', 'guarded-projects'), uid: 0, gid: 0 });
  assert.equal(mode(join(dataDir, 'memory', 'guarded-projects')), 0o711);
});

test('BULLPEN-62: without a guarded user nothing guarded is created (guarded runs are refused)', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bullpen-iso-'));
  const problems = prepareDataDirs(dataDir, { uid: 1001, gid: 1001 }, fsRecordingChowns([]), ['infra'], { user: undefined, projectNames: ['infra'] });
  assert.deepEqual(problems, []);
  assert.equal(existsSync(join(dataDir, 'guarded-repos')), false);
  assert.equal(existsSync(join(dataDir, 'memory', 'guarded-shared')), false);
  assert.equal(existsSync(join(dataDir, 'memory', 'projects', 'infra')), false, 'a guarded project never gets a coord-owned area');
});

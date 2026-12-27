import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { realFsOps } from '../fs-ops.js';
import { linuxOnly } from '../linux-only.js';
import { createCoordExec } from './coord-exec.js';
import type { CoordExec, CoordExecResult } from './coord-exec.js';
import { createDepsReadier, depCacheDirFor } from './dep-cache.js';
import type { DepsExec } from './dep-cache.js';

const NEEDS_GNU_TOOLS = linuxOnly('the dependency snapshot uses GNU chown, chmod, mv and cp flags');
const SELF = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
const OK: CoordExecResult = { code: 0, stdout: '', stderr: '' };
const PKG = { version: '1.0.0', resolved: 'https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz', integrity: 'sha512-abc' };

function lockfile(packages: Record<string, unknown>, version = 3): string {
  return JSON.stringify({ name: 'app', lockfileVersion: version, packages: { '': { name: 'app' }, ...packages } });
}

interface Fixture {
  dataDir: string;
  depsCalls: Array<{ args: string[]; env: Record<string, string> }>;
  runNpm: string[][];
  worktree: (name: string, lock: string) => string;
  ready: ReturnType<typeof createDepsReadier>;
}

function fixture(options: { ciCode?: number; rebuildCode?: number; ciGate?: Promise<void>; queueWaitMs?: number } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-deps-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  const depsCalls: Fixture['depsCalls'] = [];
  const runNpm: string[][] = [];
  const depsExec: DepsExec = async (args, cwd, env) => {
    depsCalls.push({ args, env });
    if (args[0] !== 'npm') return OK;
    await options.ciGate;
    mkdirSync(join(cwd, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(cwd, 'node_modules', '.bin'));
    writeFileSync(join(cwd, 'node_modules', 'pkg', 'index.js'), 'v1');
    chmodSync(join(cwd, 'node_modules', 'pkg', 'index.js'), 0o666);
    symlinkSync('../pkg/index.js', join(cwd, 'node_modules', '.bin', 'pkg'));
    return { ...OK, code: options.ciCode ?? 0, stderr: options.ciCode === undefined ? '' : 'npm ERR! network' };
  };
  const real = createCoordExec(undefined);
  const runExec: CoordExec = async (args, cwd) => {
    if (!args.includes('npm')) return real(args, cwd);
    runNpm.push(args);
    return { ...OK, code: options.rebuildCode ?? 0 };
  };
  const ready = createDepsReadier({ dataDir, fs: realFsOps, depsUser: SELF, owner: SELF, depsExec, bullpenExec: real, runExec, ...(options.queueWaitMs === undefined ? {} : { queueWaitMs: options.queueWaitMs }) });
  let count = 0;
  const worktree = (name: string, lock: string): string => {
    count += 1;
    const dir = join(root, `${name}-${count}`);
    mkdirSync(dir);
    writeFileSync(join(dir, 'package.json'), '{"name":"app"}');
    writeFileSync(join(dir, 'package-lock.json'), lock);
    return dir;
  };
  return { dataDir, depsCalls, runNpm, worktree, ready };
}

const runOf = (worktreeDir: string, project = 'app') => ({ project, worktreeDir, homeDir: join(worktreeDir, '..', 'home') });
const npmCis = (f: Fixture) => f.depsCalls.filter((call) => call.args[0] === 'npm');

test('BULLPEN-94: the first run builds the snapshot with no package code; later runs copy it, and no run\'s copy reaches another run or project', NEEDS_GNU_TOOLS, async () => {
  const f = fixture();
  const lock = lockfile({ 'node_modules/pkg': PKG });
  const first = f.worktree('first', lock);
  assert.deepEqual(await f.ready(runOf(first)), { outcome: 'built' });
  const [ci] = npmCis(f);
  assert.ok(ci?.args.includes('--ignore-scripts'), 'no install script runs in the build');
  assert.equal(ci?.env['npm_config_ignore_scripts'], 'true');
  assert.match(ci?.env['npm_config_cache'] ?? '', /\/build-[0-9a-f]+\/home\/\.npm$/, 'the download cache lives and dies with the build dir');
  const snapshotFile = join(depCacheDirFor(f.dataDir), 'app', readdirSync(join(depCacheDirFor(f.dataDir), 'app'))[0] ?? '', 'node_modules', 'pkg', 'index.js');
  assert.equal(statSync(snapshotFile).mode & 0o022, 0, 'nobody but Bullpen may write the snapshot');
  assert.equal(readFileSync(join(first, 'node_modules', '.bin', 'pkg'), 'utf8'), 'v1', 'the .bin link is copied as a link');
  writeFileSync(join(first, 'node_modules', 'pkg', 'index.js'), 'poisoned');
  const second = f.worktree('second', lock);
  assert.deepEqual(await f.ready(runOf(second)), { outcome: 'hit' });
  assert.equal(npmCis(f).length, 1, 'a hit installs nothing');
  assert.equal(readFileSync(join(second, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'v1');
  assert.notEqual(statSync(join(second, 'node_modules', 'pkg', 'index.js')).ino, statSync(snapshotFile).ino, 'a full copy, never a hard link');
  assert.deepEqual(await f.ready(runOf(f.worktree('other', lock), 'other')), { outcome: 'built' }, 'each project has its own snapshot');
  assert.deepEqual(await f.ready(runOf(second)), { outcome: 'none' }, 'node_modules already there');
});

test('BULLPEN-94: only lockfiles that pin every package to a registry tarball and sha512 get a snapshot', NEEDS_GNU_TOOLS, async () => {
  const cases: Array<[string, string, string]> = [
    ['git dependency', lockfile({ 'node_modules/pkg': { ...PKG, resolved: 'git+ssh://git@github.com/x/pkg.git#abc' } }), 'refused'],
    ['other registry', lockfile({ 'node_modules/pkg': { ...PKG, resolved: 'https://evil.example/pkg.tgz' } }), 'refused'],
    ['no integrity', lockfile({ 'node_modules/pkg': { version: '1.0.0', resolved: PKG.resolved } }), 'refused'],
    ['sha1 integrity', lockfile({ 'node_modules/pkg': { ...PKG, integrity: 'sha1-abc' } }), 'refused'],
    ['workspace link', lockfile({ 'node_modules/ws': { resolved: 'packages/ws', link: true }, 'packages/ws': {} }), 'refused'],
    ['lockfile v1', lockfile({ 'node_modules/pkg': PKG }, 1), 'refused'],
    ['not JSON', '{', 'refused'],
    ['bundled package', lockfile({ 'node_modules/pkg': PKG, 'node_modules/pkg/node_modules/inner': { version: '1.0.0', inBundle: true } }), 'built'],
  ];
  for (const [name, lock, outcome] of cases) {
    const f = fixture();
    assert.equal((await f.ready(runOf(f.worktree('w', lock)))).outcome, outcome, name);
    assert.equal(npmCis(f).length, outcome === 'built' ? 1 : 0, name);
  }
  const f = fixture();
  const linked = f.worktree('linked', '');
  writeFileSync(join(linked, 'real-lock.json'), lockfile({ 'node_modules/pkg': PKG }));
  realFsOps.unlink(join(linked, 'package-lock.json'));
  symlinkSync(join(linked, 'real-lock.json'), join(linked, 'package-lock.json'));
  assert.deepEqual(await f.ready(runOf(linked)), { outcome: 'none' }, 'a symlinked lockfile is never read');
  assert.equal(npmCis(f).length, 0);
  const own = f.worktree('own', lockfile({ 'node_modules/pkg': PKG }));
  writeFileSync(join(own, 'package.json'), '{"name":"app","scripts":{"test":"x","postinstall":"patch-package"}}');
  assert.deepEqual(await f.ready(runOf(own)), { outcome: 'refused', reason: 'package.json has its own install scripts (postinstall)' });
  assert.equal(npmCis(f).length, 0);
});

test('BULLPEN-236 (release reviewer on BULLPEN-94): a run that waits too long behind another run\'s cold build installs on its own', NEEDS_GNU_TOOLS, async () => {
  let release = (): void => undefined;
  const f = fixture({ ciGate: new Promise((resolve) => { release = resolve; }), queueWaitMs: 20 });
  const lock = lockfile({ 'node_modules/pkg': PKG });
  const first = f.ready(runOf(f.worktree('cold', lock)));
  const waiting = f.worktree('waiting', lock);
  assert.deepEqual(await f.ready(runOf(waiting)), { outcome: 'refused', reason: 'the dependency cache was busy with other runs' });
  release(); assert.equal((await first).outcome, 'built');
  await f.ready(runOf(f.worktree('after', lock)));
  assert.equal(realFsOps.kind(join(waiting, 'node_modules')), 'missing', 'the run that gave up never gets a copy later');
});

test('BULLPEN-94: install scripts run only in the run\'s own copy, as the run user with its HOME, and only when the lockfile has some', NEEDS_GNU_TOOLS, async () => {
  for (const scripts of [true, false]) {
    const f = fixture();
    const dir = f.worktree('w', lockfile({ 'node_modules/pkg': { ...PKG, hasInstallScript: scripts } }));
    await f.ready(runOf(dir));
    assert.deepEqual(f.runNpm, scripts ? [['env', `HOME=${runOf(dir).homeDir}`, 'npm', 'rebuild', '--no-audit', '--no-fund', '--loglevel=error']] : [], `scripts ${scripts}`);
  }
});

test('BULLPEN-94: a failed build or rebuild leaves no snapshot, build dir or node_modules behind', NEEDS_GNU_TOOLS, async () => {
  const lock = lockfile({ 'node_modules/pkg': { ...PKG, hasInstallScript: true } });
  for (const [name, options] of [['npm ci', { ciCode: 1 }], ['npm rebuild', { rebuildCode: 1 }]] as const) {
    const f = fixture(options);
    const dir = f.worktree('w', lock);
    const result = await f.ready(runOf(dir));
    assert.equal(result.outcome, 'failed', name);
    assert.match(result.reason ?? '', new RegExp(`^${name} exited 1`), name);
    assert.equal(realFsOps.kind(join(dir, 'node_modules')), 'missing', name);
    assert.deepEqual(readdirSync(depCacheDirFor(f.dataDir)).filter((entry) => entry.startsWith('build-')), [], name);
  }
  const f = fixture({ ciCode: 1 });
  await f.ready(runOf(f.worktree('w', lock)));
  assert.deepEqual(readdirSync(join(depCacheDirFor(f.dataDir), 'app')), [], 'a failed build leaves no snapshot');
});

test('BULLPEN-94 (INFRA-78): each project keeps only its two most recently used snapshots', NEEDS_GNU_TOOLS, async () => {
  const f = fixture();
  const projectDir = join(depCacheDirFor(f.dataDir), 'app');
  const snapshots = (): string[] => readdirSync(projectDir);
  const age = (name: string, year: number): void => utimesSync(join(projectDir, name, 'used'), new Date(year, 0), new Date(year, 0));
  await f.ready(runOf(f.worktree('a', lockfile({ 'node_modules/a': PKG }))));
  const [oldest] = snapshots();
  age(oldest ?? '', 2020);
  await f.ready(runOf(f.worktree('b', lockfile({ 'node_modules/b': PKG }))));
  for (const name of snapshots()) if (name !== oldest) age(name, 2021);
  await f.ready(runOf(f.worktree('c', lockfile({ 'node_modules/c': PKG }))));
  assert.equal(snapshots().length, 2);
  assert.ok(!snapshots().includes(oldest ?? ''), 'the least recently used one is removed');
});

test('BULLPEN-549: under Bullpen\'s 077 umask the build user can reach and read what npm ci needs, and runs can read the snapshot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-deps-'));
  const dataDir = join(root, 'data');
  const worktreeDir = join(root, 'worktree');
  for (const dir of [dataDir, worktreeDir]) mkdirSync(dir);
  writeFileSync(join(worktreeDir, 'package.json'), '{"name":"app"}');
  writeFileSync(join(worktreeDir, 'package-lock.json'), lockfile({ 'node_modules/pkg': PKG }));
  const modeOf = (path: string): number => statSync(path).mode & 0o777;
  const seen: number[] = [];
  const depsExec: DepsExec = async (args, cwd) => {
    if (args[0] !== 'npm') return OK;
    mkdirSync(join(cwd, 'node_modules'));
    seen.push(modeOf(depCacheDirFor(dataDir)), modeOf(join(cwd, 'package.json')), modeOf(join(cwd, 'package-lock.json')));
    return OK;
  };
  const exec: CoordExec = async () => OK;
  const ready = createDepsReadier({ dataDir, fs: realFsOps, depsUser: SELF, owner: SELF, depsExec, bullpenExec: exec, runExec: exec });
  const previousMask = process.umask(0o077);
  try {
    assert.deepEqual(await ready({ project: 'app', worktreeDir, homeDir: root }), { outcome: 'built' });
  } finally {
    process.umask(previousMask);
  }
  assert.deepEqual(seen, [0o755, 0o644, 0o644]);
  const projectDir = join(depCacheDirFor(dataDir), 'app');
  assert.deepEqual([projectDir, join(projectDir, readdirSync(projectDir)[0] ?? '')].map(modeOf), [0o755, 0o755]);
});

test('BULLPEN-549: a failed npm ci records npm\'s error lines, not its closing log hint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-deps-'));
  const worktreeDir = join(root, 'worktree');
  for (const dir of [join(root, 'data'), worktreeDir]) mkdirSync(dir);
  writeFileSync(join(worktreeDir, 'package.json'), '{"name":"app"}');
  writeFileSync(join(worktreeDir, 'package-lock.json'), lockfile({ 'node_modules/pkg': PKG }));
  const stderr = 'npm error code EACCES\nnpm error syscall open\nnpm error A complete log of this run can be found in: /x/debug.log\n';
  const exec: CoordExec = async () => OK;
  const depsExec: DepsExec = async (args) => (args[0] === 'npm' ? { code: 243, stdout: '', stderr } : OK);
  const ready = createDepsReadier({ dataDir: join(root, 'data'), fs: realFsOps, depsUser: SELF, owner: SELF, depsExec, bullpenExec: exec, runExec: exec });
  assert.deepEqual(await ready({ project: 'app', worktreeDir, homeDir: root }), { outcome: 'failed', reason: 'npm ci exited 243: npm error code EACCES | npm error syscall open' });
});

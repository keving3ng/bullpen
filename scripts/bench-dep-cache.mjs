// BULLPEN-94: before/after timing of a run's npm dependencies. Before is a cold `npm ci` with a fresh HOME (what a
// coordinator did); after is the real dep-cache module (dist/), one build then hits. `npm ls --all` must pass after
// each, so the work really happened. Every role runs as the caller's own uid, so this never runs the build's kill-all.
// Usage: npm run build && node scripts/bench-dep-cache.mjs <dir with package.json and package-lock.json> [runs=3]
import { execFile, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [source, runsArg = '3'] = process.argv.slice(2);
if (source === undefined) throw new Error('usage: node scripts/bench-dep-cache.mjs <project dir> [runs]');
const runs = Number(runsArg);
const dist = resolve(import.meta.dirname, '..', 'dist');
const { createDepsReadier } = await import(join(dist, 'coordinator/dep-cache.js'));
const { KILL_ALL_COORD_PROCESSES } = await import(join(dist, 'coordinator/coord-exec.js'));
const { realFsOps } = await import(join(dist, 'fs-ops.js'));

const exec = (args, cwd, env) => new Promise((done) => {
  execFile(args[0], args.slice(1), { cwd, env, maxBuffer: 1 << 24, timeout: 600_000 }, (error, stdout, stderr) => {
    done({ code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1, stdout, stderr });
  });
});
const path = { PATH: process.env.PATH ?? '' };
const isKillAll = (args) => args.join(' ') === KILL_ALL_COORD_PROCESSES.join(' ');
const me = { uid: process.getuid(), gid: process.getgid() };
const tmp = (name) => mkdtempSync(join(tmpdir(), `bench-deps-${name}-`));
const worktree = () => {
  const dir = tmp('wt');
  for (const file of ['package.json', 'package-lock.json']) cpSync(join(source, file), join(dir, file));
  return dir;
};
const verified = (dir) => {
  execFileSync('npm', ['ls', '--all'], { cwd: dir, stdio: 'ignore' });
  return `npm ls ok, ${readdirSync(join(dir, 'node_modules')).length} top-level entries`;
};
const seconds = (since) => `${((performance.now() - since) / 1000).toFixed(2)} s`;
const cleanup = (...dirs) => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); };

for (let i = 1; i <= runs; i += 1) {
  const dir = worktree();
  const home = tmp('home');
  const began = performance.now();
  execFileSync('npm', ['ci', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir, env: { ...path, HOME: home }, stdio: 'ignore' });
  console.log(`before ${i}: cold npm ci ${seconds(began)}, ${verified(dir)}`);
  cleanup(dir, home);
}

const data = tmp('data');
const ready = createDepsReadier({
  dataDir: data, fs: realFsOps, depsUser: me, owner: me,
  depsExec: (args, cwd, env) => (isKillAll(args) ? Promise.resolve({ code: 0, stdout: '', stderr: '' }) : exec(args, cwd, env)),
  bullpenExec: (args, cwd) => exec(args, cwd, path),
  runExec: (args, cwd) => exec(args, cwd, path),
});
for (let i = 0; i <= runs; i += 1) {
  const dir = worktree();
  const home = tmp('home');
  const began = performance.now();
  const result = await ready({ project: 'bench', worktreeDir: dir, homeDir: home });
  const took = seconds(began);
  if (result.outcome !== 'built' && result.outcome !== 'hit') throw new Error(`deps ${result.outcome}: ${result.reason ?? ''}`);
  console.log(`after ${i}: deps ${result.outcome} ${took}, ${verified(dir)}`);
  cleanup(dir, home);
}
cleanup(data);

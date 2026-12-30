import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boundedLog, createGitRunner, gitExecOptions } from './git.js';
import { buildGitAuthEnv, buildHardenedGitAuthEnv, GITHUB_CREDENTIAL_HELPER } from './env.js';

test('createGitRunner passes the extra env so git sees the credential helper config', async () => {
  const git = createGitRunner();
  const cwd = mkdtempSync(join(tmpdir(), 'bullpen-git-'));
  const result = await git(['config', '--get', 'credential.https://github.com.helper'], cwd, buildGitAuthEnv('tok-value-123'));
  assert.equal(result.code, 0);
  assert.equal(result.stdout.trim(), GITHUB_CREDENTIAL_HELPER);
});

test('createGitRunner without extra env has no helper configured', async () => {
  const git = createGitRunner();
  const cwd = mkdtempSync(join(tmpdir(), 'bullpen-git-'));
  const result = await git(['config', '--get', 'credential.https://github.com.helper'], cwd);
  assert.notEqual(result.code, 0);
});

test('gitExecOptions runs git as the coord uid/gid with no readable global or system config when configured', () => {
  const options = gitExecOptions('/data/repos/x', { GITHUB_TOKEN: 't' }, { user: { uid: 1001, gid: 1002 } });
  assert.equal(options.uid, 1001);
  assert.equal(options.gid, 1002);
  assert.equal(options.cwd, '/data/repos/x');
  assert.equal(options.env?.['HOME'], '/nonexistent');
  assert.equal(options.env?.['GIT_CONFIG_GLOBAL'], '/dev/null');
  assert.equal(options.env?.['GIT_CONFIG_NOSYSTEM'], '1');
  assert.equal(options.env?.['GITHUB_TOKEN'], 't');
  assert.equal(options.env?.['GIT_TERMINAL_PROMPT'], '0');
});

test('gitExecOptions carries no uid/gid and keeps the process HOME when isolation is off', () => {
  const options = gitExecOptions('/w', undefined, {});
  assert.equal('uid' in options, false);
  assert.equal('gid' in options, false);
  assert.equal(options.env?.['HOME'], process.env['HOME']);
});

test('createGitRunner disables hooks with -c core.hooksPath=/dev/null', async () => {
  const git = createGitRunner();
  const cwd = mkdtempSync(join(tmpdir(), 'bullpen-git-'));
  const result = await git(['config', '--get', 'core.hooksPath'], cwd);
  assert.equal(result.stdout.trim(), '/dev/null');
});

const PLANT_TOKEN = 'planted-test-token-value-42';
const IDENTITY_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

function plantedRepo(): { repo: string; remote: string; marker: string } {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-planted-'));
  const marker = join(root, 'marker');
  const remote = join(root, 'remote.git');
  const repo = join(root, 'repo');
  const sh = (args: string[], cwd: string): void => {
    execFileSync('git', args, { cwd, env: { ...process.env, ...IDENTITY_ENV, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'ignore' });
  };
  sh(['init', '--quiet', '--bare', '--initial-branch=main', remote], root);
  sh(['init', '--quiet', '--initial-branch=main', repo], root);
  sh(['commit', '--quiet', '--allow-empty', '-m', 'one'], repo);
  sh(['push', '--quiet', remote, 'HEAD:refs/heads/main'], repo);
  const script = (name: string): string => {
    const path = join(root, `${name}.sh`);
    writeFileSync(path, `#!/bin/sh\necho ${name} >> "${marker}"\ncat > "${root}/${name}.stdin" 2>/dev/null\nexit 0\n`);
    chmodSync(path, 0o755);
    return path;
  };
  sh(['config', 'credential.helper', `!${script('helper-unscoped')}`], repo);
  sh(['config', 'credential.https://github.com.helper', `!${script('helper-scoped')}`], repo);
  sh(['config', 'core.fsmonitor', script('fsmonitor')], repo);
  const hooksDir = join(root, 'planted-hooks');
  mkdirSync(hooksDir);
  for (const hook of ['reference-transaction', 'post-checkout', 'pre-push']) {
    writeFileSync(join(hooksDir, hook), `#!/bin/sh\necho hook-${hook} >> "${marker}"\n`);
    chmodSync(join(hooksDir, hook), 0o755);
    writeFileSync(join(repo, '.git', 'hooks', hook), `#!/bin/sh\necho githook-${hook} >> "${marker}"\n`);
    chmodSync(join(repo, '.git', 'hooks', hook), 0o755);
  }
  sh(['config', 'core.hooksPath', hooksDir], repo);
  rmSync(marker, { force: true });
  return { repo, remote, marker };
}

const CREDENTIAL_QUERY = 'protocol=https\nhost=github.com\n\n';
const CREDENTIAL_APPROVAL = `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${PLANT_TOKEN}\n\n`;

function planted(marker: string): string {
  return existsSync(marker) ? readFileSync(marker, 'utf8') : '';
}

test('control: without hardening, repo-planted helpers, hooks and fsmonitor all run (and a helper sees the token)', () => {
  const { repo, remote, marker } = plantedRepo();
  const env = { ...process.env, ...buildGitAuthEnv(PLANT_TOKEN), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync('git', ['credential', 'approve'], { cwd: repo, env, input: CREDENTIAL_APPROVAL });
  execFileSync('git', ['status'], { cwd: repo, env, stdio: 'ignore' });
  execFileSync('git', ['fetch', '--quiet', remote, '+refs/heads/main:refs/remotes/origin/main'], { cwd: repo, env, stdio: 'ignore' });
  const seen = planted(marker);
  for (const name of ['helper-unscoped', 'helper-scoped', 'fsmonitor', 'hook-reference-transaction']) assert.match(seen, new RegExp(name), name);
});

test('hardened token-bearing git: repo-planted credential.helper never runs or sees the token; only Bullpen\'s helper answers', async () => {
  const { repo, marker } = plantedRepo();
  const env = buildHardenedGitAuthEnv(PLANT_TOKEN, repo);
  const fill = await new Promise<string>((resolve, reject) => {
    const child = execFile('git', ['credential', 'fill'], { cwd: repo, env: { PATH: process.env['PATH'] ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...env } }, (error, stdout) => (error === null ? resolve(stdout) : reject(error)));
    child.stdin?.end(CREDENTIAL_QUERY);
  });
  assert.match(fill, new RegExp(`password=${PLANT_TOKEN}`));
  assert.match(fill, /username=x-access-token/);
  const approve = execFileSync('git', ['credential', 'approve'], { cwd: repo, env: { PATH: process.env['PATH'] ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...env }, input: CREDENTIAL_APPROVAL });
  assert.equal(String(approve), '');
  assert.equal(planted(marker), '', 'no planted helper ran');
});

test('hardened token-bearing git: repo-planted hooks (hooks dir and core.hooksPath) and core.fsmonitor never run', async () => {
  const { repo, remote, marker } = plantedRepo();
  const git = createGitRunner();
  const env = { ...buildHardenedGitAuthEnv(PLANT_TOKEN, repo), ...IDENTITY_ENV };
  const steps = [
    ['fetch', '--quiet', remote, '+refs/heads/main:refs/remotes/origin/main'],
    ['status'],
    ['worktree', 'add', '-B', 'bullpen/T-1', join(repo, '..', 'wt'), 'origin/main'],
    ['push', '--quiet', remote, 'HEAD:refs/heads/other'],
  ];
  for (const args of steps) {
    const result = await git(args, repo, env);
    assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}`);
  }
  assert.equal(planted(marker), '', 'no planted hook or fsmonitor ran');
});

test('BULLPEN-775: a bounded git log asks for one commit more than its bound, so a list of exactly that length is whole and a longer one says where it was cut', async () => {
  const history = (count: number) => async (options: string[]): Promise<string> => {
    const asked = Number(options[options.indexOf('-n') + 1]);
    return Array.from({ length: Math.min(count, asked) }, (_, index) => `sha${index}\0subject ${index}\0`).join('');
  };
  const read = async (count: number): Promise<unknown> => boundedLog(history(count), { limit: 2, fields: ['%H', '%s'] });
  const newest = [['sha0', 'subject 0'], ['sha1', 'subject 1']];
  assert.deepEqual(await read(0), { items: [] });
  assert.deepEqual(await read(2), { items: newest });
  assert.deepEqual(await read(3), { items: newest, cutAt: 2 });
});

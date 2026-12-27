import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redactor } from '../../store/redact.js';
import { checkoutEnv, createCheckout, fillCheckout } from './checkout.js';
import type { Checkout } from './checkout.js';
import { collectFiles } from './collect.js';
import { filesSchema, redactFiles, workspaceSchema } from './files.js';

const SECRET = 'sk-secret-value-123';
const IDENTITY = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.test', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.test' };

const redact = (text: string): string => text.split(SECRET).join('[redacted]');

function originRepo(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'origin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, ...IDENTITY };
  execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: dir, env });
  execFileSync('git', ['commit', '--quiet', '--allow-empty', '-m', 'base'], { cwd: dir, env });
  return dir;
}

async function checkoutOf(t: TestContext, repo: string, bundle?: string): Promise<Checkout> {
  const checkout = createCheckout({ PATH: process.env['PATH'] ?? '', ...IDENTITY }, undefined, tmpdir());
  t.after(() => rmSync(join(checkout.repoDir, '..'), { recursive: true, force: true }));
  await fillCheckout(checkout, { repo, baseRef: 'main', bundle, notes: [{ area: 'project', name: 'seen.md', text: 'seen' }] });
  t.after(() => rmSync(join(checkout.baseObjects ?? '', '..'), { recursive: true, force: true }));
  return checkout;
}

function commitFile(checkout: Checkout, name: string, text: string): void {
  writeFileSync(join(checkout.repoDir, name), text);
  const env = { ...process.env, ...IDENTITY };
  execFileSync('git', ['add', name], { cwd: checkout.repoDir, env });
  execFileSync('git', ['commit', '--quiet', '-m', name], { cwd: checkout.repoDir, env });
}

test('returns the result, notes and commits, and a later attempt starts from those commits', async (t) => {
  const repo = originRepo(t);
  const first = await checkoutOf(t, repo);
  const env = checkoutEnv(first);
  writeFileSync(env['BULLPEN_RESULT_FILE'] ?? '', `{"summary":"${SECRET}"}`);
  writeFileSync(join(env['BULLPEN_MEMORY_SHARED'] ?? '', 'new.md'), 'learned');
  commitFile(first, 'work.txt', 'work');
  const files = await collectFiles(first, redact);
  assert.equal(files.result, '{"summary":"[redacted]"}');
  assert.deepEqual(files.notes, [{ area: 'project', name: 'seen.md', text: 'seen' }, { area: 'shared', name: 'new.md', text: 'learned' }]);
  assert.equal(files.problems, undefined);
  const second = await checkoutOf(t, repo, files.bundle);
  assert.equal(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: second.repoDir, encoding: 'utf8' }), 'work.txt\n');
});

test('leaves out commits that hold a secret and notes that are links', async (t) => {
  const checkout = await checkoutOf(t, originRepo(t));
  commitFile(checkout, 'key.txt', SECRET);
  symlinkSync('/etc/hosts', join(checkout.noteDirs.shared, 'link.md'));
  const files = await collectFiles(checkout, redact);
  assert.equal(files.bundle, undefined);
  assert.deepEqual(files.notes?.map((note) => note.name), ['seen.md']);
  assert.equal(files.problems?.length, 2);
});

test('BULLPEN-527: a secret anywhere in the bundled objects keeps the commits back, whatever the job git settings say', async (t) => {
  const repo = originRepo(t);
  const cases: [string, (checkout: Checkout) => void][] = [
    ['removed again in a later commit', (checkout) => {
      commitFile(checkout, 'key.txt', SECRET);
      commitFile(checkout, 'key.txt', 'gone');
    }],
    ['only in a file name', (checkout) => commitFile(checkout, `${SECRET}.txt`, 'x')],
    ['in a commit message the job settings re-encode', (checkout) => {
      commitFile(checkout, 'other.txt', 'x');
      const env = { ...process.env, ...IDENTITY };
      execFileSync('git', ['commit', '--quiet', '--allow-empty', '-m', SECRET], { cwd: checkout.repoDir, env });
      execFileSync('git', ['config', 'i18n.logOutputEncoding', 'UTF-16'], { cwd: checkout.repoDir, env });
    }],
    ['hidden by a graft', (checkout) => {
      commitFile(checkout, 'key.txt', SECRET);
      commitFile(checkout, 'other.txt', 'x');
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout.repoDir, encoding: 'utf8' }).trim();
      writeFileSync(join(checkout.repoDir, '.git', 'info', 'grafts'), `${head} ${checkout.base ?? ''}\n`);
    }],
  ];
  for (const [name, commit] of cases) {
    const checkout = await checkoutOf(t, repo);
    commit(checkout);
    const files = await collectFiles(checkout, redact);
    assert.equal(files.bundle, undefined, name);
    assert.match(files.problems?.join() ?? '', /hold a secret/, name);
  }
});

test('BULLPEN-527: collecting never runs a transport named in the job git settings', async (t) => {
  const checkout = await checkoutOf(t, originRepo(t));
  commitFile(checkout, 'gone.txt', 'gone');
  const marker = join(checkout.outDir, 'ran');
  const inRepo = (...args: string[]): string => execFileSync('git', args, { cwd: checkout.repoDir, encoding: 'utf8' }).trim();
  const blob = inRepo('rev-parse', 'HEAD:gone.txt');
  rmSync(join(checkout.repoDir, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
  inRepo('config', 'core.repositoryformatversion', '1');
  inRepo('config', 'extensions.partialclone', 'trap');
  inRepo('config', 'remote.trap.promisor', 'true');
  inRepo('config', 'remote.trap.url', `ext::sh -c touch% ${marker}`);
  inRepo('config', 'protocol.ext.allow', 'always');
  const files = await collectFiles(checkout, redact);
  assert.equal(files.bundle, undefined);
  assert.deepEqual(files.problems, ['git bundle failed while collecting the commits']);
  assert.equal(existsSync(marker), false);
});

test('refuses note names that leave their folder and repo addresses that run programs', () => {
  const workspace = { repo: 'https://example.test/r.git', baseRef: 'main' };
  assert.equal(workspaceSchema.safeParse(workspace).success, true);
  assert.equal(workspaceSchema.safeParse({ ...workspace, notes: [{ area: 'shared', name: '../x.md', text: '' }] }).success, false);
  assert.equal(workspaceSchema.safeParse({ ...workspace, repo: 'https://x:token-value@example.test/r.git' }).success, false);
  assert.equal(workspaceSchema.safeParse({ ...workspace, repo: 'ext::sh -c id' }).success, false);
  assert.equal(workspaceSchema.safeParse({ ...workspace, baseRef: '--upload-pack=id' }).success, false);
});

test('redacts the text of returned files', () => {
  const redactor = new Redactor();
  redactor.register(SECRET);
  const files = redactFiles((text) => redactor.redact(text), { result: SECRET, notes: [{ area: 'shared', name: 'a.md', text: SECRET }] });
  assert.equal(JSON.stringify(files).includes(SECRET), false);
});

test('drops text that no longer fits once decoded or redacted', async (t) => {
  const checkout = await checkoutOf(t, originRepo(t));
  writeFileSync(join(checkout.noteDirs.shared, 'binary.md'), Buffer.from([0xff, 0xfe]));
  writeFileSync(join(checkout.noteDirs.shared, 'grows.md'), 'x'.repeat(60 * 1024));
  writeFileSync(join(checkout.outDir, 'result.json'), 'x'.repeat(60 * 1024));
  const files = await collectFiles(checkout, (text) => text.replaceAll('x', 'xx'));
  assert.deepEqual(files.notes?.map((note) => note.name), ['seen.md']);
  assert.equal(files.result, undefined);
  assert.equal(files.problems?.length, 3);
  assert.equal(filesSchema.safeParse(files).success, true);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGitRunner } from './git.js';
import { branchName, removeWorktree, saveUnpushedBranch, savedBranchFor, SNAPSHOT_MAX_FILE_BYTES, looksLikeSecret } from './worktree.js';

const git = createGitRunner();
const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

async function run(args: string[], cwd: string): Promise<string> {
  const result = await git(args, cwd, IDENTITY);
  assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

async function fixture(): Promise<{ clone: string; worktree: string; commit: (name: string) => Promise<string> }> {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-save-'));
  const remote = join(root, 'remote.git');
  const clone = join(root, 'clone');
  const worktree = join(root, 'vivi--VIVI-9', 'vivi');
  await run(['init', '--quiet', '--bare', '--initial-branch=main', remote], root);
  await run(['init', '--quiet', '--initial-branch=main', clone], root);
  writeFileSync(join(clone, 'README.md'), 'readme\n');
  await run(['add', '-A'], clone);
  await run(['commit', '--quiet', '-m', 'seed'], clone);
  await run(['remote', 'add', 'origin', remote], clone);
  await run(['push', '--quiet', 'origin', 'main'], clone);
  await run(['fetch', '--quiet', 'origin'], clone);
  mkdirSync(join(root, 'vivi--VIVI-9'));
  await run(['worktree', 'add', '--quiet', '-B', branchName('VIVI-9'), worktree, 'origin/main'], clone);
  return {
    clone,
    worktree,
    commit: async (name) => {
      writeFileSync(join(worktree, name), `${name}\n`);
      await run(['add', '-A'], worktree);
      await run(['commit', '--quiet', '-m', name], worktree);
      return run(['rev-parse', 'HEAD'], worktree);
    },
  };
}

test('unpushed commits are kept on bullpen-saved/<ticket>-<run> and survive the worktree removal', async () => {
  const f = await fixture();
  const head = await f.commit('work.txt');
  const outcome = await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'run12345abcdef', f.worktree);
  assert.deepEqual(outcome, { kind: 'saved', branches: [savedBranchFor('VIVI-9', 'run12345abcdef')], commits: 1, uncommitted: false });
  await removeWorktree(git, f.clone, f.worktree, 'VIVI-9', async () => undefined);
  assert.equal(await run(['rev-parse', 'bullpen-saved/VIVI-9-run12345abcdef'], f.clone), head);
  assert.equal((await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branchName('VIVI-9')}`], f.clone)).code, 1, 'the ticket branch itself is gone');
});

test('a branch whose commits are all pushed saves nothing', async () => {
  const f = await fixture();
  await f.commit('done.txt');
  await run(['push', '--quiet', 'origin', 'HEAD:main'], f.worktree);
  assert.deepEqual(await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'run1'), { kind: 'none' });
  assert.deepEqual(await saveUnpushedBranch(git, f.clone, 'VIVI-10', 'run1'), { kind: 'none' }, 'no such branch');
  assert.deepEqual(await saveUnpushedBranch(git, join(f.clone, 'missing'), 'VIVI-9', 'run1'), { kind: 'none' }, 'no clone');
});

test('a failing count is reported as failed, so the caller keeps the worktree', async () => {
  const failing = async (args: string[]) => (args[0] === 'rev-list' ? { code: 128, stdout: '', stderr: 'fatal: bad object' } : { code: 0, stdout: '', stderr: '' });
  const f = await fixture();
  const outcome = await saveUnpushedBranch(failing, f.clone, 'VIVI-9', 'run1');
  assert.equal(outcome.kind, 'failed');
});

test('uncommitted changes (tracked and untracked) are saved as a snapshot commit on top, without touching the worktree', async () => {
  const f = await fixture();
  const head = await f.commit('work.txt');
  writeFileSync(join(f.worktree, 'work.txt'), 'edited\n');
  writeFileSync(join(f.worktree, 'new.txt'), 'new\n');
  const outcome = await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'run2', f.worktree);
  assert.deepEqual(outcome, { kind: 'saved', branches: ['bullpen-saved/VIVI-9-run2'], commits: 2, uncommitted: true });
  assert.equal(await run(['rev-parse', 'bullpen-saved/VIVI-9-run2^'], f.clone), head);
  assert.equal(await run(['show', 'bullpen-saved/VIVI-9-run2:new.txt'], f.clone), 'new');
  assert.equal(await run(['show', 'bullpen-saved/VIVI-9-run2:work.txt'], f.clone), 'edited');
  assert.equal(await run(['status', '--porcelain'], f.worktree), 'M work.txt\n?? new.txt', 'the worktree is unchanged (output trimmed)');
});

test('only uncommitted changes, no unpushed commit: still saved', async () => {
  const f = await fixture();
  writeFileSync(join(f.worktree, 'draft.txt'), 'draft\n');
  const outcome = await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'run3', f.worktree);
  assert.equal(outcome.kind, 'saved');
});

test('a saved branch is never overwritten: a second save of the same name takes a suffix and both survive', async () => {
  const f = await fixture();
  const first = await f.commit('one.txt');
  assert.equal((await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'leftover', f.worktree)).kind, 'saved');
  await run(['reset', '--quiet', '--hard', 'origin/main'], f.worktree);
  const second = await f.commit('two.txt');
  const outcome = await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'leftover', f.worktree);
  assert.deepEqual(outcome, { kind: 'saved', branches: ['bullpen-saved/VIVI-9-leftover-2'], commits: 1, uncommitted: false });
  assert.equal(await run(['rev-parse', 'bullpen-saved/VIVI-9-leftover'], f.clone), first);
  assert.equal(await run(['rev-parse', 'bullpen-saved/VIVI-9-leftover-2'], f.clone), second);
});

test('uncommitted files over the snapshot limit are not copied into the clone: failed, so the worktree is kept', async () => {
  const f = await fixture();
  writeFileSync(join(f.worktree, 'dump.bin'), Buffer.alloc(SNAPSHOT_MAX_FILE_BYTES + 1));
  const outcome = await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'run4', f.worktree);
  assert.equal(outcome.kind, 'failed');
  assert.match(outcome.kind === 'failed' ? outcome.message : '', /dump\.bin is \d+ bytes, over the snapshot limit/);
  assert.equal((await git(['rev-parse', '--verify', '--quiet', 'refs/heads/bullpen-saved/VIVI-9-run4'], f.clone)).code, 1);
});

test('staged files count against the snapshot limits too', async () => {
  const f = await fixture();
  writeFileSync(join(f.worktree, 'big.bin'), Buffer.alloc(SNAPSHOT_MAX_FILE_BYTES + 1));
  await run(['add', 'big.bin'], f.worktree);
  const outcome = await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'run5', f.worktree);
  assert.equal(outcome.kind, 'failed');
  assert.match(outcome.kind === 'failed' ? outcome.message : '', /big\.bin is \d+ bytes/);
});

test('an uncommitted file that looks like a credential is never copied into the clone: the worktree is kept', async () => {
  const f = await fixture();
  writeFileSync(join(f.worktree, '.env.local'), 'API_KEY=x\n');
  const outcome = await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'run6', f.worktree);
  assert.equal(outcome.kind, 'failed');
  assert.match(outcome.kind === 'failed' ? outcome.message : '', /\.env\.local looks like a secret/);
  assert.equal(looksLikeSecret('src/app.ts'), false);
  assert.equal(looksLikeSecret('src/tokenizer.ts'), false);
  assert.equal(looksLikeSecret('src/secrets-manager.ts'), false);
  assert.equal(looksLikeSecret('keys/id_ed25519'), true);
});

test('BULLPEN-485: a committed source file with a credential-like name is saved; the same name uncommitted or as data is not', async () => {
  const cases: [string, 'committed' | 'untracked' | 'staged', 'saved' | 'failed'][] = [
    ['secrets.ts', 'committed', 'saved'],
    ['token.py', 'committed', 'saved'],
    ['secrets.ts', 'untracked', 'failed'],
    ['secrets.ts', 'staged', 'failed'],
    ['secrets.json', 'committed', 'failed'],
    ['.env', 'committed', 'failed'],
    ['.env.js', 'committed', 'failed'],
  ];
  for (const [name, state, expected] of cases) {
    const f = await fixture();
    if (state === 'committed') await f.commit(name);
    writeFileSync(join(f.worktree, name), 'edited\n');
    if (state === 'staged') await run(['add', name], f.worktree);
    const outcome = await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'run485', f.worktree);
    assert.equal(outcome.kind, expected, `BULLPEN-485: ${name}, ${state}`);
  }
});

test('a worktree switched off the ticket branch: both its HEAD and the ticket branch are kept', async () => {
  const f = await fixture();
  const onTicket = await f.commit('ticket.txt');
  await run(['checkout', '--quiet', '-b', 'experiment', 'origin/main'], f.worktree);
  const onOther = await f.commit('other.txt');
  const outcome = await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'run7', f.worktree);
  assert.deepEqual(outcome, { kind: 'saved', branches: ['bullpen-saved/VIVI-9-run7', 'bullpen-saved/VIVI-9-run7-2'], commits: 2, uncommitted: false });
  assert.equal(await run(['rev-parse', 'bullpen-saved/VIVI-9-run7'], f.clone), onOther);
  assert.equal(await run(['rev-parse', 'bullpen-saved/VIVI-9-run7-2'], f.clone), onTicket);
});

test('a detached HEAD with commits is kept; the ticket branch it already contains is not saved twice', async () => {
  const f = await fixture();
  await f.commit('one.txt');
  await run(['checkout', '--quiet', '--detach'], f.worktree);
  const detached = await f.commit('two.txt');
  const outcome = await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'run8', f.worktree);
  assert.deepEqual(outcome, { kind: 'saved', branches: ['bullpen-saved/VIVI-9-run8'], commits: 2, uncommitted: false });
  assert.equal(await run(['rev-parse', 'bullpen-saved/VIVI-9-run8'], f.clone), detached);
});

test('deleting a tracked secret-named file is saved (nothing secret is copied)', async () => {
  const f = await fixture();
  writeFileSync(join(f.worktree, '.npmrc'), 'registry=x\n');
  await f.commit('setup.txt');
  await run(['rm', '--quiet', '.npmrc'], f.worktree);
  const outcome = await saveUnpushedBranch(git, f.clone, 'VIVI-9', 'run9', f.worktree);
  assert.equal(outcome.kind, 'saved');
});

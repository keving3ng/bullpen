import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGitRunner } from '../coordinator/git.js';
import { blameLines, buildCandidate, CandidateRefused, MainMoved } from './candidate.js';

const git = createGitRunner();
const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

async function run(args: string[], cwd: string): Promise<string> {
  const result = await git(args, cwd, IDENTITY);
  assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

async function commit(work: string, path: string, text: string, message: string): Promise<string> {
  writeFileSync(join(work, path), text);
  await run(['add', '-A'], work);
  await run(['commit', '--quiet', '-m', message], work);
  return run(['rev-parse', 'HEAD'], work);
}

type MergeKind = 'clean' | 'hand edit' | 'hand-resolved conflict' | 'octopus';

async function merge(work: string, kind: MergeKind): Promise<void> {
  if (kind === 'hand-resolved conflict') {
    assert.equal((await git(['merge', '--quiet', '--no-edit', 'side'], work, IDENTITY)).code, 1, 'the merge conflicts');
    await commit(work, 'shared.txt', 'ours and side\n', 'Merge branch side');
    return;
  }
  await run(['merge', '--quiet', '--no-ff', '--no-edit', 'side', ...(kind === 'octopus' ? ['third'] : [])], work);
  if (kind !== 'hand edit') return;
  writeFileSync(join(work, 'extra.txt'), 'slipped into the merge\n');
  await run(['add', '-A'], work);
  await run(['commit', '--quiet', '--amend', '--no-edit'], work);
}

async function candidateOverMerge(kind: MergeKind): Promise<{ picked: string[]; files: string; side: string; ours: string }> {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-candidate-'));
  try {
    const remote = join(root, 'remote.git');
    const work = join(root, 'work');
    const checkParentDir = join(root, 'check');
    mkdirSync(checkParentDir);
    await run(['init', '--quiet', '--bare', '--initial-branch=main', remote], root);
    await run(['init', '--quiet', '--initial-branch=main', work], root);
    await commit(work, 'shared.txt', 'base\n', 'seed');
    const live = await run(['rev-parse', 'HEAD'], work);
    await commit(work, 'held.txt', 'held\n', 'BULLPEN-1: held change');
    await run(['checkout', '--quiet', '-b', 'side'], work);
    const side = await commit(work, kind === 'hand-resolved conflict' ? 'shared.txt' : 'side.txt', 'side\n', 'BULLPEN-2: side branch');
    if (kind === 'octopus') {
      await run(['checkout', '--quiet', '-b', 'third', 'main'], work);
      await commit(work, 'third.txt', 'third\n', 'BULLPEN-4: third branch');
    }
    await run(['checkout', '--quiet', 'main'], work);
    const ours = await commit(work, kind === 'hand-resolved conflict' ? 'shared.txt' : 'ours.txt', 'ours\n', 'BULLPEN-3: main change');
    await merge(work, kind);
    await commit(work, 'after.txt', 'after\n', 'BULLPEN-5: after the merge');
    await run(['push', '--quiet', remote, 'HEAD:refs/heads/main'], work);
    const main = await run(['rev-parse', 'HEAD'], work);
    const candidate = await buildCandidate({
      trustedGit: git, checkParentDir, repoUrl: remote, authEnv: {}, identityEnv: IDENTITY,
      releaseId: 'abcdef0123456789', expectedHead: main, base: live, held: ['BULLPEN-1'], alreadyLive: [],
    });
    const files = await run(['ls-tree', '--name-only', candidate.bundle.commit], remote);
    rmSync(candidate.bundle.dir, { recursive: true, force: true });
    return { picked: candidate.picked, files, side, ours };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('BULLPEN-325: a merge commit on main is skipped only when re-merging its parents gives exactly its tree', async () => {
  const clean = await candidateOverMerge('clean');
  assert.equal(clean.picked.length, 3, 'its parents and the commit after it are picked; the merge itself is not');
  assert.deepEqual(clean.picked.slice(0, 2).sort(), [clean.side, clean.ours].sort());
  assert.equal(clean.files, 'after.txt\nours.txt\nshared.txt\nside.txt', 'the candidate carries both sides, not the held change');
  for (const kind of ['hand edit', 'hand-resolved conflict', 'octopus'] as const) {
    await assert.rejects(candidateOverMerge(kind), (error: Error) => error instanceof CandidateRefused && /merge commit .* a candidate cannot pick/.test(error.message), kind);
  }
});

test('BULLPEN-515: an unreachable remote and a moved main are told apart from a candidate that cannot be built', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-unbuilt-'));
  try {
    const remote = join(root, 'remote.git');
    const work = join(root, 'work');
    await run(['init', '--quiet', '--bare', '--initial-branch=main', remote], root);
    await run(['init', '--quiet', '--initial-branch=main', work], root);
    const base = await commit(work, 'a.txt', 'one\n', 'seed');
    const main = await commit(work, 'b.txt', 'two\n', 'BULLPEN-1: only change');
    await run(['push', '--quiet', remote, 'HEAD:refs/heads/main'], work);
    const cases = [
      ['unreachable', join(root, 'missing.git'), main, Error],
      ['moved', remote, base, MainMoved],
      ['everything held', remote, main, CandidateRefused],
    ] as const;
    for (const [name, repoUrl, expectedHead, expected] of cases) {
      const input = { trustedGit: git, checkParentDir: root, repoUrl, authEnv: {}, identityEnv: IDENTITY, releaseId: 'abcdef0123456789', expectedHead, base, held: ['BULLPEN-1'], alreadyLive: [] };
      await assert.rejects(buildCandidate(input), (error: Error) => error.constructor === expected, name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('BULLPEN-424: a finding\'s line is placed on the commit that last changed it, and a bad place on none', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-blame-'));
  try {
    const remote = join(root, 'remote.git');
    const work = join(root, 'work');
    const checkParentDir = join(root, 'check');
    mkdirSync(checkParentDir);
    await run(['init', '--quiet', '--bare', '--initial-branch=main', remote], root);
    await run(['init', '--quiet', '--initial-branch=main', work], root);
    const first = await commit(work, 'a.ts', 'one\ntwo\n', 'BULLPEN-1: first');
    const second = await commit(work, 'a.ts', 'one\nchanged\n', 'BULLPEN-2: second');
    await run(['push', '--quiet', remote, 'HEAD:refs/heads/main'], work);
    const blamed = await blameLines({
      trustedGit: git, checkParentDir, repoUrl: remote, authEnv: {}, identityEnv: IDENTITY, expectedHead: second,
      locations: [{ path: 'a.ts', line: 1 }, { path: 'a.ts', line: 2 }, { path: 'a.ts', line: 9 }, { path: 'gone.ts', line: 1 }],
    });
    assert.deepEqual(blamed, [first, second, undefined, undefined]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createGitRunner } from './git.js';
import { fileRepoProposal, MAX_PROPOSAL_BYTES } from './repo-proposal.js';
import type { CreateDocumentInput } from '../clients/workbench.js';
import type { RepoProposalInput } from './repo-proposal.js';

const git = createGitRunner();
const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const SECRET = 'ghp_secret-value-in-doc';

async function run(args: string[], cwd: string): Promise<string> {
  const result = await git(args, cwd, IDENTITY);
  assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

interface Fixture {
  checkParent: string;
  created: CreateDocumentInput[];
  submitted: string[];
  input: (path: string, overrides?: Partial<RepoProposalInput>) => RepoProposalInput;
}

/** A bare "GitHub" remote whose main has the design doc, plus a branch with a different version of it. */
async function fixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'bullpen-proposal-'));
  const remote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  const checkParent = join(root, 'check');
  mkdirSync(checkParent);
  await run(['init', '--quiet', '--bare', '--initial-branch=main', remote], root);
  await run(['init', '--quiet', '--initial-branch=main', seed], root);
  write(seed, 'docs/specs/idea.md', `# Idea to prototype\n\nThe design. Token ${SECRET}.\n`);
  write(seed, 'docs/big.md', 'x'.repeat(MAX_PROPOSAL_BYTES + 1));
  write(seed, 'src/app.md', 'not docs\n');
  symlinkSync('../src/app.md', join(seed, 'docs/link.md'));
  await run(['add', '-A'], seed);
  await run(['commit', '--quiet', '-m', 'seed'], seed);
  await run(['push', '--quiet', remote, 'HEAD:refs/heads/main'], seed);
  write(seed, 'docs/specs/idea.md', '# Unreviewed branch version\n');
  write(seed, 'docs/branch-only.md', '# Only on a branch\n');
  await run(['add', '-A'], seed);
  await run(['commit', '--quiet', '-m', 'branch'], seed);
  await run(['push', '--quiet', remote, 'HEAD:refs/heads/bullpen/BULLPEN-76'], seed);
  const created: CreateDocumentInput[] = [];
  const submitted: string[] = [];
  return {
    checkParent,
    created,
    submitted,
    input: (path, overrides = {}) => ({
      request: { path, title: `Design ${SECRET}` },
      trustedGit: git,
      checkParentDir: checkParent,
      repoUrl: remote,
      authEnv: {},
      projectId: 'bullpen',
      ticketId: 'BULLPEN-76',
      workbench: {
        createDocument: async (input) => {
          created.push(input);
          return { id: 'doc-7', version: 2, revision: 5 };
        },
        submitDocument: async (id, version, revision) => {
          submitted.push(`${id}@${version}.${revision}`);
        },
      },
      redact: (text) => text.split(SECRET).join('[redacted]'),
      alreadyFiled: () => false,
      ...overrides,
    }),
  };
}

test('BULLPEN-85: a doc on main is filed and submitted as a redacted proposal from main, not from any branch', async () => {
  const f = await fixture();
  const outcome = await fileRepoProposal(f.input('docs/specs/idea.md'));
  assert.equal(outcome.kind, 'filed');
  assert.deepEqual(f.submitted, ['doc-7@2.5'], 'submitted for review with the created version and revision');
  const doc = f.created[0];
  assert.equal(doc?.projectId, 'bullpen');
  assert.equal(doc?.kind, 'proposal');
  assert.equal(doc?.title, 'Design [redacted]');
  assert.match(doc?.content ?? '', /^_Filed by Bullpen for BULLPEN-76 from `docs\/specs\/idea\.md` on main at [0-9a-f]{12}\._\n\n# Idea to prototype\n/);
  assert.ok(!(doc?.content ?? '').includes(SECRET), 'redacted before it leaves Bullpen');
  assert.ok(!(doc?.content ?? '').includes('Unreviewed branch version'));
  assert.deepEqual(readdirSync(f.checkParent), [], 'the fresh repository is removed');
  const again = await fileRepoProposal(f.input('docs/specs/idea.md', { alreadyFiled: (blob) => outcome.kind === 'filed' && blob === outcome.blob }));
  assert.equal(again.kind, 'already_filed', 'the same content is never filed twice');
  assert.equal(f.created.length, 1);
});

test('BULLPEN-85: only a regular Markdown file under docs/ on main can be filed', async () => {
  const f = await fixture();
  const cases: [string, RegExp][] = [
    ['src/app.md', /only a file under docs\//],
    ['docs/../src/app.md', /unusual segment/],
    ['docs/.hidden.md', /unusual segment/],
    ['docs/specs/idea.txt', /only a Markdown/],
    ['docs/branch-only.md', /not a regular file on main/],
    ['docs/link.md', /not a regular file on main/],
    ['docs/big.md', /larger than/],
  ];
  for (const [path, expected] of cases) {
    await assert.rejects(fileRepoProposal(f.input(path)), expected, path);
  }
  assert.equal(f.created.length, 0);
  assert.deepEqual(readdirSync(f.checkParent), []);
});

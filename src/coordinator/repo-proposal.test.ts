import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createGitRunner } from './git.js';
import { fileRepoProposal, MAX_PICTURE_BYTES, MAX_PROPOSAL_BYTES, ProposalRequest } from './repo-proposal.js';
import type { ArtifactUpload } from '../clients/workbench-artifacts.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { CreateDocumentInput } from '../clients/workbench.js';
import type { PublishedDocument } from '../documents/digest.js';
import type { RepoProposalInput } from './repo-proposal.js';

const git = createGitRunner();
const IDENTITY = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const SECRET = 'ghp_secret-value-in-doc';

async function run(args: string[], cwd: string): Promise<string> {
  const result = await git(args, cwd, IDENTITY);
  assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

const PNG = Buffer.from('\x89PNG\r\n\x1a\nmockup-a', 'latin1');
const WEBP = Buffer.from('RIFF\0\0\0\0WEBPmockup-b', 'latin1');
const VISUAL = [
  '# Three directions',
  '![Direction A](mockups/a.png)',
  '![Direction B, phone](mockups/b.webp "phone width")',
  '![Gone](mockups/gone.png)',
  '![Branch only](mockups/branch.png)',
  '![Outside](../../../outside.png)',
  '![Huge](mockups/huge.png)',
  '![Vector](mockups/c.svg)',
  '![Elsewhere](https://example.com/x.png) and ![Again](mockups/a.png)',
].join('\n\n');

function write(root: string, path: string, text: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

interface Fixture {
  checkParent: string;
  created: CreateDocumentInput[];
  uploads: ArtifactUpload[];
  submitted: string[];
  digested: PublishedDocument[];
  input: (path: string, overrides?: Partial<RepoProposalInput>) => RepoProposalInput;
}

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
  write(seed, 'docs/design/visual.md', VISUAL);
  write(seed, 'docs/design/mockups/a.png', PNG);
  write(seed, 'docs/design/mockups/b.webp', WEBP);
  write(seed, 'docs/design/mockups/c.svg', '<svg/>');
  write(seed, 'docs/design/mockups/huge.png', Buffer.concat([PNG, Buffer.alloc(MAX_PICTURE_BYTES)]));
  await run(['add', '-A'], seed);
  await run(['commit', '--quiet', '-m', 'seed'], seed);
  await run(['push', '--quiet', remote, 'HEAD:refs/heads/main'], seed);
  write(seed, 'docs/specs/idea.md', '# Unreviewed branch version\n');
  write(seed, 'docs/branch-only.md', '# Only on a branch\n');
  write(seed, 'docs/design/mockups/branch.png', PNG);
  await run(['add', '-A'], seed);
  await run(['commit', '--quiet', '-m', 'branch'], seed);
  await run(['push', '--quiet', remote, 'HEAD:refs/heads/bullpen/BULLPEN-76'], seed);
  const created: CreateDocumentInput[] = [];
  const submitted: string[] = [];
  const digested: PublishedDocument[] = [];
  const uploads: ArtifactUpload[] = [];
  return {
    checkParent,
    created,
    uploads,
    submitted,
    digested,
    input: (path, overrides = {}) => ({
      request: { path, title: `Design ${SECRET}` },
      trustedGit: git,
      checkParentDir: checkParent,
      repoUrl: remote,
      authEnv: {},
      projectId: 'bullpen',
      ticketId: 'BULLPEN-76',
      ticket: { labels: [] },
      claimToken: 'claim-76',
      workbench: {
        createDocument: async (input) => {
          created.push(input);
          return { id: 'doc-7', version: 2, revision: 5 };
        },
        submitDocument: async (id, version, revision, options) => {
          submitted.push(`${id}@${version}.${revision}${options?.routine === true ? ' routine' : ''}`);
          return { id, version: version + 1, revision };
        },
      },
      digest: { add: async (document) => { digested.push(document); } },
      attach: async (artifact) => {
        uploads.push(artifact);
        return { id: `ART-${uploads.length}` };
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

test('BULLPEN-299: a proposal that holds a decision, or does not say, goes to review; one declared to hold none is published and goes in the digest', async () => {
  const cases: [string, unknown, boolean][] = [
    ['decision', 'product_direction', true],
    ['not stated', undefined, true],
    ['unknown value', 'nothing much', true],
    ['no decision', 'none', false],
  ];
  for (const [name, decision, review] of cases) {
    const f = await fixture();
    const request = ProposalRequest.parse({ path: 'docs/specs/idea.md', title: `Design ${SECRET}`, decision });
    const outcome = await fileRepoProposal(f.input(request.path, { request }));
    assert.equal(outcome.kind === 'filed' && outcome.review, review, name);
    assert.deepEqual(f.submitted, [review ? 'doc-7@2.5' : 'doc-7@2.5 routine'], name);
    assert.deepEqual(f.digested, review ? [] : [{ docId: 'doc-7', projectId: 'bullpen', title: 'Design [redacted]' }], name);
  }
});

test('BULLPEN-483: a document filed for a ticket names it, and goes to review when security work or a Workbench refusal means it may not skip it', async () => {
  const refusal = (status: number): WorkbenchError => new WorkbenchError(`refused ${SECRET}`, status);
  const cases: [string, { ticket?: RepoProposalInput['ticket']; create?: Error; routine?: Error }, boolean, number][] = [
    ['an ordinary ticket', {}, false, 1],
    ['a security ticket', { ticket: { labels: [' Security '] } }, true, 1],
    ['a security-core ticket', { ticket: { labels: ['security-core'] } }, true, 1],
    ['labels that cannot be read', { ticket: { labels: [], labelsUnreadable: true } }, true, 1],
    ['a ticket that was never read', { ticket: undefined }, true, 1],
    ['Workbench refuses the link to the ticket', { create: refusal(409) }, true, 2],
    ['Workbench refuses to publish it as routine', { routine: refusal(403) }, true, 1],
  ];
  for (const [name, options, review, creates] of cases) {
    const f = await fixture();
    const creations: Parameters<RepoProposalInput['workbench']['createDocument']>[0][] = [];
    const submits: (boolean | undefined)[] = [];
    const base = f.input('docs/specs/idea.md');
    const outcome = await fileRepoProposal({
      ...base,
      request: ProposalRequest.parse({ path: 'docs/specs/idea.md', title: 'Design', decision: 'none' }),
      ...('ticket' in options ? { ticket: options.ticket } : {}),
      workbench: {
        createDocument: async (document) => {
          creations.push(document);
          if (options.create !== undefined && document.task !== undefined) throw options.create;
          return { id: 'doc-7', version: 2, revision: 5 };
        },
        submitDocument: async (id, version, revision, sent) => {
          if (options.routine !== undefined && sent?.routine === true) throw options.routine;
          submits.push(sent?.routine);
          return { id, version: version + 1, revision };
        },
      },
    });
    assert.deepEqual(creations[0]?.task, { id: 'BULLPEN-76', claimToken: 'claim-76' }, name);
    assert.equal(creations.length, creates, name);
    assert.equal(outcome.kind === 'filed' && outcome.review, review, name);
    assert.deepEqual(submits, [review ? undefined : true], name);
    assert.equal(f.digested.length, review ? 0 : 1, name);
    assert.ok(!JSON.stringify(outcome).includes(SECRET), name);
  }
  const down = await fixture();
  const input = down.input('docs/specs/idea.md');
  await assert.rejects(fileRepoProposal({ ...input, workbench: { ...input.workbench, createDocument: async () => { throw new WorkbenchError('down', 503); } } }), /down/, 'an outage is not a refusal, so nothing is filed twice');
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

test('BULLPEN-182: a proposal\'s relative pictures are uploaded from the same commit and shown; any that cannot come along is reported', async () => {
  const f = await fixture();
  const outcome = await fileRepoProposal(f.input('docs/design/visual.md'));
  assert.ok(outcome.kind === 'filed');
  assert.deepEqual(f.uploads.map((u) => [u.projectId, u.taskId, u.filename, u.mimeType, Buffer.from(u.bytes).equals(u.mimeType === 'image/png' ? PNG : WEBP)]), [
    ['bullpen', undefined, 'a.png', 'image/png', true],
    ['bullpen', undefined, 'b.webp', 'image/webp', true],
  ], 'each picture once, the project\'s own artifact');
  assert.equal(f.uploads[0]?.sourceKey, `bullpen-proposal/bullpen/${outcome.commit}/docs/design/mockups/a.png`, 'a retry stores no second copy');
  const content = f.created[0]?.content ?? '';
  for (const shown of ['![Direction A](artifact:ART-1)', '![Direction B, phone](artifact:ART-2)', '![Again](artifact:ART-1)', '![Elsewhere](https://example.com/x.png)', '![Gone](mockups/gone.png)']) {
    assert.ok(content.includes(shown), shown);
  }
  assert.equal(outcome.pictures, 2);
  const expected: [string, RegExp][] = [
    ['gone', /^`mockups\/gone\.png` is missing: there is no file `docs\/design\/mockups\/gone\.png` on main/],
    ['not at the doc\'s commit', /^`mockups\/branch\.png` is missing/],
    ['outside the repo', /^`\.\.\/\.\.\/\.\.\/outside\.png` points outside the repo, so it is refused\.$/],
    ['over the size limit', /^`mockups\/huge\.png` is too large \(\d+ bytes; the limit is 10 MiB\)\.$/],
    ['another type', /^`mockups\/c\.svg` is not a PNG, JPEG, WebP or GIF picture\.$/],
  ];
  assert.equal(outcome.pictureProblems.length, expected.length, outcome.pictureProblems.join('\n'));
  expected.forEach(([name, line], index) => assert.match(outcome.pictureProblems[index] ?? '', line, name));
  assert.ok(content.includes(`_Pictures that could not be shown: ${outcome.pictureProblems.join(' ')}_`), 'named in the document too');
  assert.deepEqual(readdirSync(f.checkParent), []);

  const failing = await fixture();
  const refused = await fileRepoProposal(failing.input('docs/design/visual.md', { attach: async () => { throw new Error('HTTP 503'); } }));
  assert.ok(refused.kind === 'filed', 'a failed upload never stops the filing');
  assert.equal(refused.pictures, 0);
  assert.match(refused.pictureProblems.join('\n'), /`mockups\/a\.png` could not be uploaded to Workbench: HTTP 503\./);
});

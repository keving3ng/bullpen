import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { WorkbenchClient } from '../clients/workbench.js';
import type { GitRunner } from './worktree.js';

/**
 * BULLPEN-85: a coordinator may not write Workbench documents, but its result may name a finished design doc on
 * main (`proposal`). Bullpen then reads that doc itself, from main fetched into a fresh repository it owns (never
 * the coordinator-writable clone), and files and submits it as a proposal under its own proposal identity, so it
 * lands in Kevin's review queue. Only Markdown under `docs/` is accepted, at most MAX_PROPOSAL_BYTES.
 */

/** The coordinator's request. A malformed one never invalidates the result: it reads as unset. */
export const ProposalRequest = z.object({ path: z.string().min(1).max(300), title: z.string().min(1).max(200) });
export type ProposalRequest = z.infer<typeof ProposalRequest>;

/** Bullpen's Workbench identity for repo proposals: it only creates and submits proposal documents. */
export const PROPOSAL_AGENT = 'bullpen-proposals';
export const MAX_PROPOSAL_BYTES = 256 * 1024;
const MAIN_REF = 'refs/heads/main';
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const MAX_STDERR_CHARS = 300;
const DIR_PREFIX = 'bullpen-proposal-';
/** Plain path segments only: no `..`, no hidden files, no spaces or shell or git revision syntax. */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/** Why `path` may not be filed, or undefined when it is a Markdown file under docs/ with plain segments. */
export function proposalPathProblem(path: string): string | undefined {
  const segments = path.split('/');
  if (segments[0] !== 'docs' || segments.length < 2) return 'only a file under docs/ can be filed';
  if (!segments.every((segment) => SEGMENT.test(segment))) return 'the path has an empty, hidden or unusual segment';
  if (!path.endsWith('.md')) return 'only a Markdown (.md) file can be filed';
  return undefined;
}

export interface RepoProposalInput {
  request: ProposalRequest;
  /** Git as Bullpen itself (never a coordinator user). */
  trustedGit: GitRunner;
  /** Bullpen-owned dir the fresh repository is created in (and removed from), and trusted git's cwd. */
  checkParentDir: string;
  repoUrl: string;
  /** Hardened GitHub credential env (buildHardenedGitAuthEnv). */
  authEnv: Record<string, string>;
  /** The Workbench project the document is filed in. */
  projectId: string;
  /** Names the run in the document's first line (for example "BULLPEN-76"). */
  ticketId: string;
  /** Workbench as PROPOSAL_AGENT. */
  workbench: Pick<WorkbenchClient, 'createDocument' | 'submitDocument'>;
  /** Applied to the title and content before they leave Bullpen. */
  redact: (text: string) => string;
  /** True when this exact file content was already filed (the caller's record); nothing is filed again. */
  alreadyFiled: (blob: string) => boolean;
}

export type RepoProposalOutcome =
  | { kind: 'filed'; docId: string; commit: string; blob: string }
  | { kind: 'already_filed'; commit: string; blob: string };

async function step(input: RepoProposalInput, args: string[], what: string, env: Record<string, string> = {}): Promise<string> {
  const result = await input.trustedGit(args, input.checkParentDir, { GIT_NO_REPLACE_OBJECTS: '1', ...env });
  if (result.code !== 0) throw new Error(`${what} failed (exit ${result.code}): ${result.stderr.trim().slice(0, MAX_STDERR_CHARS)}`);
  return result.stdout;
}

interface MainDoc {
  commit: string;
  blob: string;
  text: string;
}

async function readMainDoc(input: RepoProposalInput, repo: string): Promise<MainDoc> {
  const path = input.request.path;
  const git = (args: string[], what: string, env?: Record<string, string>): Promise<string> =>
    step(input, ['-C', repo, '--no-replace-objects', ...args], what, env);
  await step(input, ['init', '--quiet', '--bare', repo], 'git init');
  await git(['fetch', '--quiet', '--no-tags', input.repoUrl, `+${MAIN_REF}:${MAIN_REF}`], 'git fetch of main', input.authEnv);
  const commit = (await git(['rev-parse', '--verify', `${MAIN_REF}^{commit}`], 'git rev-parse of main')).trim();
  if (!SHA_PATTERN.test(commit)) throw new Error('main is not a commit id');
  // ls-tree names the entry's mode and type, so a symlink or submodule at the path is refused, not followed.
  const entry = (await git(['ls-tree', '--full-tree', commit, '--', path], 'git ls-tree')).trim();
  const match = /^100(?:644|755) blob ([0-9a-f]{40})\t(.*)$/.exec(entry);
  if (match === null || match[2] !== path) throw new Error(`${path} is not a regular file on main`);
  const blob = match[1] ?? '';
  const size = Number((await git(['cat-file', '-s', blob], 'git cat-file size')).trim());
  if (!Number.isInteger(size) || size > MAX_PROPOSAL_BYTES) throw new Error(`${path} is larger than ${MAX_PROPOSAL_BYTES} bytes`);
  const text = await git(['cat-file', 'blob', blob], 'git cat-file');
  if (text.trim() === '') throw new Error(`${path} is empty on main`);
  return { commit, blob, text };
}

/** The filed document: a first line naming where it came from, then the doc exactly as on main. */
function proposalContent(input: RepoProposalInput, doc: MainDoc): string {
  return `_Filed by Bullpen for ${input.ticketId} from \`${input.request.path}\` on main at ${doc.commit.slice(0, 12)}._\n\n${doc.text}`;
}

/**
 * Reads the requested doc from main and files and submits it for Kevin's review. Throws (after removing its dir)
 * when the path is refused, the doc is not a regular file on main, is too large, or Workbench refuses it.
 */
export async function fileRepoProposal(input: RepoProposalInput): Promise<RepoProposalOutcome> {
  const problem = proposalPathProblem(input.request.path);
  if (problem !== undefined) throw new Error(`${input.request.path}: ${problem}`);
  const dir = mkdtempSync(join(input.checkParentDir, DIR_PREFIX));
  let doc: MainDoc;
  try {
    doc = await readMainDoc(input, join(dir, 'repo.git'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (input.alreadyFiled(doc.blob)) return { kind: 'already_filed', commit: doc.commit, blob: doc.blob };
  const created = await input.workbench.createDocument({
    projectId: input.projectId,
    kind: 'proposal',
    title: input.redact(input.request.title),
    content: input.redact(proposalContent(input, doc)),
  });
  await input.workbench.submitDocument(created.id, created.version, created.revision);
  return { kind: 'filed', docId: created.id, commit: doc.commit, blob: doc.blob };
}

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, posix } from 'node:path';
import { z } from 'zod';
import { artifactPicture, pictureType } from '../clients/workbench-artifacts.js';
import type { ArtifactUploader } from '../clients/workbench-artifacts.js';
import type { WorkbenchClient } from '../clients/workbench.js';
import type { GitRunner } from './worktree.js';

/**
 * BULLPEN-85: a coordinator may not write Workbench documents, but its result may name a finished design doc on
 * main (`proposal`). Bullpen then reads that doc itself, from main fetched into a fresh repository it owns (never
 * the coordinator-writable clone), and files and submits it as a proposal under its own proposal identity, so it
 * lands in Kevin's review queue. Only Markdown under `docs/` is accepted, at most MAX_PROPOSAL_BYTES.
 *
 * BULLPEN-182: pictures the doc shows by a relative path (`![alt](mockups/b-phone.png)`) come along. Each is read from
 * the same commit as the doc, must stay inside the repo, be a regular PNG, JPEG, WebP or GIF file (by its bytes) of
 * at most MAX_PICTURE_BYTES, and is uploaded as a Workbench artifact of the project; the filed doc then shows it as
 * `![alt](artifact:ART-…)` (Workbench BENCH-152). A picture that cannot come along keeps its link and is named, with
 * the reason, at the top of the doc and in `pictureProblems`, which Bullpen writes on the ticket.
 */

/** The coordinator's request. A malformed one never invalidates the result: it reads as unset. */
export const ProposalRequest = z.object({ path: z.string().min(1).max(300), title: z.string().min(1).max(200) });
export type ProposalRequest = z.infer<typeof ProposalRequest>;

/** Bullpen's Workbench identity for repo proposals: it only creates and submits proposal documents and uploads their pictures (and a done result's, BULLPEN-182). */
export const PROPOSAL_AGENT = 'bullpen-proposals';
export const MAX_PROPOSAL_BYTES = 256 * 1024;
/** Workbench's own artifact limit. */
export const MAX_PICTURE_BYTES = 10 * 1024 * 1024;
const MAX_PICTURES = 20;
const MAX_PICTURES_TOTAL_BYTES = 40 * 1024 * 1024;
const PICTURE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
/** `![alt](target)` or `![alt](target "title")`: the alt has no brackets or line breaks, the target no spaces. */
const PICTURE_LINK = /!\[([^\]\n]*)\]\(\s*([^\s()]+)(?:\s+"[^"\n]*")?\s*\)/g;
/** A target with a scheme (https:, data:, artifact:) or a fragment is not a repo file and is left alone. */
const NOT_A_FILE = /^(?:[A-Za-z][A-Za-z0-9+.-]*:|#)/;
const SHOWN_TARGET_CHARS = 120;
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
  /** BULLPEN-182: uploads the doc's pictures as the project's artifacts, as PROPOSAL_AGENT. */
  attach: ArtifactUploader;
  /** Applied to the title and content before they leave Bullpen. */
  redact: (text: string) => string;
  /** True when this exact file content was already filed (the caller's record); nothing is filed again. */
  alreadyFiled: (blob: string) => boolean;
}

export type RepoProposalOutcome =
  /** `pictures`: how many came along; `pictureProblems`: one plain line per picture that did not. */
  | { kind: 'filed'; docId: string; commit: string; blob: string; pictures: number; pictureProblems: string[] }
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

type RepoGit = (args: string[], what: string, env?: Record<string, string>) => Promise<string>;

/** The regular file's blob and size at `commit`, or undefined when there is none (missing, a link, a folder, a submodule). */
async function regularFile(git: RepoGit, commit: string, path: string): Promise<{ blob: string; size: number } | undefined> {
  // ls-tree names the entry's mode and type, so a symlink or submodule at the path is refused, not followed.
  const entry = await git(['ls-tree', '-z', '--full-tree', commit, '--', path], 'git ls-tree');
  const match = /^100(?:644|755) blob ([0-9a-f]{40})\t([^\0]*)\0$/.exec(entry);
  if (match === null || match[2] !== path) return undefined;
  const blob = match[1] ?? '';
  const size = Number((await git(['cat-file', '-s', blob], 'git cat-file size')).trim());
  if (!Number.isInteger(size)) throw new Error(`git gave no size for ${path}`);
  return { blob, size };
}

async function readMainDoc(input: RepoProposalInput, git: RepoGit, repo: string): Promise<MainDoc> {
  const path = input.request.path;
  await step(input, ['init', '--quiet', '--bare', repo], 'git init');
  await git(['fetch', '--quiet', '--no-tags', input.repoUrl, `+${MAIN_REF}:${MAIN_REF}`], 'git fetch of main', input.authEnv);
  const commit = (await git(['rev-parse', '--verify', `${MAIN_REF}^{commit}`], 'git rev-parse of main')).trim();
  if (!SHA_PATTERN.test(commit)) throw new Error('main is not a commit id');
  const file = await regularFile(git, commit, path);
  if (file === undefined) throw new Error(`${path} is not a regular file on main`);
  if (file.size > MAX_PROPOSAL_BYTES) throw new Error(`${path} is larger than ${MAX_PROPOSAL_BYTES} bytes`);
  const text = await git(['cat-file', 'blob', file.blob], 'git cat-file');
  if (text.trim() === '') throw new Error(`${path} is empty on main`);
  return { commit, blob: file.blob, text };
}

// ---- BULLPEN-182: the doc's pictures ----------------------------------------------------------

interface Picture {
  /** The link target exactly as written in the doc. */
  target: string;
  /** Its repo path. */
  path: string;
  bytes: Buffer;
  mime: string;
}

interface Pictures {
  found: Picture[];
  problems: string[];
}

function shown(target: string): string {
  return `\`${target.slice(0, SHOWN_TARGET_CHARS).replace(/`/g, "'")}\``;
}

/** The distinct relative targets of the doc's picture links (URLs, artifact links and fragments left out). */
function pictureTargets(text: string): string[] {
  const targets = new Set<string>();
  for (const match of text.matchAll(PICTURE_LINK)) {
    const target = match[2] ?? '';
    if (!NOT_A_FILE.test(target)) targets.add(target);
  }
  return [...targets];
}

/** The repo path a target names, relative to the doc's folder, or why it names none. */
function repoPathOf(docPath: string, target: string): { path: string } | { problem: string } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(target.split(/[?#]/, 1)[0] ?? '');
  } catch {
    return { problem: 'is not a readable path' };
  }
  if (decoded.startsWith('/') || decoded.includes('\\') || /[\0-\x1f]/.test(decoded)) return { problem: 'is not a path relative to the proposal, so it is not filed' };
  const path = posix.normalize(posix.join(posix.dirname(docPath), decoded));
  if (path === '..' || path.startsWith('../') || path.startsWith('/')) return { problem: 'points outside the repo, so it is refused' };
  if (path.split('/').some((segment) => segment === '.git')) return { problem: 'points into git\'s own files, so it is refused' };
  const extension = posix.extname(path).slice(1).toLowerCase();
  if (!PICTURE_EXTENSIONS.has(extension)) return { problem: 'is not a PNG, JPEG, WebP or GIF picture' };
  return { path };
}

/** Reads each linked picture from `commit` into memory; anything that cannot come along is a problem line. */
async function readPictures(git: RepoGit, docPath: string, commit: string, text: string, outDir: string): Promise<Pictures> {
  const found: Picture[] = [];
  const problems: string[] = [];
  const shortCommit = commit.slice(0, 12);
  let total = 0;
  for (const target of pictureTargets(text)) {
    const where = repoPathOf(docPath, target);
    if ('problem' in where) {
      problems.push(`${shown(target)} ${where.problem}.`);
      continue;
    }
    if (found.length >= MAX_PICTURES) {
      problems.push(`${shown(target)} is over the limit of ${MAX_PICTURES} pictures in one proposal.`);
      continue;
    }
    const file = await regularFile(git, commit, where.path);
    if (file === undefined) {
      problems.push(`${shown(target)} is missing: there is no file \`${where.path}\` on main at ${shortCommit}.`);
      continue;
    }
    if (file.size > MAX_PICTURE_BYTES || total + file.size > MAX_PICTURES_TOTAL_BYTES) {
      const limit = file.size > MAX_PICTURE_BYTES ? `${MAX_PICTURE_BYTES / 1024 / 1024} MiB` : `${MAX_PICTURES_TOTAL_BYTES / 1024 / 1024} MiB for all pictures together`;
      problems.push(`${shown(target)} is too large (${file.size} bytes; the limit is ${limit}).`);
      continue;
    }
    // The bytes go to a file Bullpen owns (git's stdout is text); the path is literal, never a pattern.
    await git(['--literal-pathspecs', `--work-tree=${outDir}`, 'checkout', '--quiet', commit, '--', where.path], 'git checkout of a picture');
    const bytes = readFileSync(join(outDir, where.path));
    const type = pictureType(bytes);
    if (type === undefined) {
      problems.push(`${shown(target)} is not a PNG, JPEG, WebP or GIF picture by its contents.`);
      continue;
    }
    total += bytes.length;
    found.push({ target, path: where.path, bytes, mime: type.mime });
  }
  return { found, problems };
}

/** Uploads each picture; the targets that came along, mapped to their artifact ids. An upload that fails is a problem line. */
async function uploadPictures(input: RepoProposalInput, commit: string, pictures: Pictures): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const picture of pictures.found) {
    try {
      const { id } = await input.attach({
        projectId: input.projectId,
        filename: posix.basename(picture.path),
        mimeType: picture.mime,
        bytes: picture.bytes,
        source: { external: false, source: 'bullpen-proposal', path: picture.path, commit },
        sourceKey: `bullpen-proposal/${input.projectId}/${commit}/${picture.path}`,
      });
      ids.set(picture.target, id);
    } catch (error) {
      pictures.problems.push(`${shown(picture.target)} could not be uploaded to Workbench: ${error instanceof Error ? error.message : String(error)}.`);
    }
  }
  return ids;
}

/** The doc with each uploaded picture's link rewritten to its artifact; every other link stays as written. */
function withArtifactLinks(text: string, ids: ReadonlyMap<string, string>): string {
  return text.replace(PICTURE_LINK, (link, alt: string, target: string) => {
    const id = ids.get(target);
    return id === undefined ? link : artifactPicture(alt, id);
  });
}

/**
 * The filed document: a first line naming where it came from, a line naming any picture that did not come along,
 * then the doc as on main with its uploaded pictures' links pointing at their artifacts.
 */
function proposalContent(input: RepoProposalInput, doc: MainDoc, ids: ReadonlyMap<string, string>, problems: readonly string[]): string {
  const origin = `_Filed by Bullpen for ${input.ticketId} from \`${input.request.path}\` on main at ${doc.commit.slice(0, 12)}._`;
  const missing = problems.length === 0 ? '' : `\n\n_Pictures that could not be shown: ${problems.join(' ')}_`;
  return `${origin}${missing}\n\n${withArtifactLinks(doc.text, ids)}`;
}

/**
 * Reads the requested doc and its pictures from main, uploads the pictures and files and submits the doc for Kevin's
 * review. Throws (after removing its dir) when the path is refused, the doc is not a regular file on main, is too
 * large, or Workbench refuses the document. A picture that cannot come along never stops the filing.
 */
export async function fileRepoProposal(input: RepoProposalInput): Promise<RepoProposalOutcome> {
  const problem = proposalPathProblem(input.request.path);
  if (problem !== undefined) throw new Error(`${input.request.path}: ${problem}`);
  const dir = mkdtempSync(join(input.checkParentDir, DIR_PREFIX));
  let doc: MainDoc;
  let pictures: Pictures;
  try {
    const repo = join(dir, 'repo.git');
    const git: RepoGit = (args, what, env) => step(input, ['-C', repo, '--no-replace-objects', ...args], what, env);
    doc = await readMainDoc(input, git, repo);
    if (input.alreadyFiled(doc.blob)) return { kind: 'already_filed', commit: doc.commit, blob: doc.blob };
    const outDir = join(dir, 'pictures');
    mkdirSync(outDir);
    pictures = await readPictures(git, input.request.path, doc.commit, doc.text, outDir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const ids = await uploadPictures(input, doc.commit, pictures);
  const created = await input.workbench.createDocument({
    projectId: input.projectId,
    kind: 'proposal',
    title: input.redact(input.request.title),
    content: input.redact(proposalContent(input, doc, ids, pictures.problems)),
  });
  await input.workbench.submitDocument(created.id, created.version, created.revision);
  const pictureProblems = pictures.problems.map((line) => input.redact(line));
  return { kind: 'filed', docId: created.id, commit: doc.commit, blob: doc.blob, pictures: ids.size, pictureProblems };
}

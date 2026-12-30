import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, posix } from 'node:path';
import { z } from 'zod';
import { artifactPicture, pictureType } from '../clients/workbench-artifacts.js';
import type { ArtifactUploader } from '../clients/workbench-artifacts.js';
import { WorkbenchError } from '../clients/workbench.js';
import type { CreateDocumentInput, WorkbenchClient, WorkbenchDocumentRef, WorkbenchTicket } from '../clients/workbench.js';
import { DOCUMENT_DECISIONS, mayHoldSecurityWork, needsKevinsReview } from '../documents/review-rule.js';
import type { DocumentDigest } from '../documents/digest.js';
import type { GitRunner } from './worktree.js';

export const ProposalRequest = z.object({
  path: z.string().min(1).max(300),
  title: z.string().min(1).max(200),
  decision: z.enum(DOCUMENT_DECISIONS).optional().catch(undefined),
  overtaken: z.string().trim().min(1).max(1000).optional(),
});
export type ProposalRequest = z.infer<typeof ProposalRequest>;

export const PROPOSAL_AGENT = 'bullpen-proposals';
export const MAX_PROPOSAL_BYTES = 256 * 1024;
export const MAX_PICTURE_BYTES = 10 * 1024 * 1024;
const MAX_PICTURES = 20;
const MAX_PICTURES_TOTAL_BYTES = 40 * 1024 * 1024;
const PICTURE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
const PICTURE_LINK = /!\[([^\]\n]*)\]\(\s*([^\s()]+)(?:\s+"[^"\n]*")?\s*\)/g;
const NOT_A_FILE = /^(?:[A-Za-z][A-Za-z0-9+.-]*:|#)/;
const SHOWN_TARGET_CHARS = 120;
const MAIN_REF = 'refs/heads/main';
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const MAX_STDERR_CHARS = 300;
const DIR_PREFIX = 'bullpen-proposal-';
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

export function proposalPathProblem(path: string): string | undefined {
  const segments = path.split('/');
  if (segments[0] !== 'docs' || segments.length < 2) return 'only a file under docs/ can be filed';
  if (!segments.every((segment) => SEGMENT.test(segment))) return 'the path has an empty, hidden or unusual segment';
  if (!path.endsWith('.md')) return 'only a Markdown (.md) file can be filed';
  return undefined;
}

export interface RepoProposalInput {
  request: ProposalRequest;
  trustedGit: GitRunner;
  checkParentDir: string;
  repoUrl: string;
  authEnv: Record<string, string>;
  projectId: string;
  ticketId: string;
  ticket: Pick<WorkbenchTicket, 'labels' | 'labelsUnreadable'> | undefined;
  claimToken: string;
  workbench: Pick<WorkbenchClient, 'createDocument' | 'submitDocument'>;
  digest: DocumentDigest;
  attach: ArtifactUploader;
  redact: (text: string) => string;
  alreadyFiled: (blob: string) => boolean;
}

export type RepoProposalOutcome =
  | { kind: 'filed'; docId: string; review: boolean; commit: string; blob: string; pictures: number; pictureProblems: string[]; notLinked?: string; routineRefused?: string }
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

async function regularFile(git: RepoGit, commit: string, path: string): Promise<{ blob: string; size: number } | undefined> {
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

interface Picture {
  target: string;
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

function pictureTargets(text: string): string[] {
  const targets = new Set<string>();
  for (const match of text.matchAll(PICTURE_LINK)) {
    const target = match[2] ?? '';
    if (!NOT_A_FILE.test(target)) targets.add(target);
  }
  return [...targets];
}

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

function withArtifactLinks(text: string, ids: ReadonlyMap<string, string>): string {
  return text.replace(PICTURE_LINK, (link, alt: string, target: string) => {
    const id = ids.get(target);
    return id === undefined ? link : artifactPicture(alt, id);
  });
}

function proposalContent(input: RepoProposalInput, doc: MainDoc, ids: ReadonlyMap<string, string>, problems: readonly string[]): string {
  const origin = `_Filed by Bullpen for ${input.ticketId} from \`${input.request.path}\` on main at ${doc.commit.slice(0, 12)}._`;
  const missing = problems.length === 0 ? '' : `\n\n_Pictures that could not be shown: ${problems.join(' ')}_`;
  return `${origin}${missing}\n\n${withArtifactLinks(doc.text, ids)}`;
}

function refusalOf(error: unknown): string {
  if (error instanceof WorkbenchError && error.status >= 400 && error.status < 500) return error.message;
  throw error;
}

async function createForTicket(input: RepoProposalInput, document: CreateDocumentInput): Promise<{ created: WorkbenchDocumentRef; notLinked?: string }> {
  try {
    return { created: await input.workbench.createDocument({ ...document, task: { id: input.ticketId, claimToken: input.claimToken } }) };
  } catch (error) {
    const notLinked = input.redact(refusalOf(error));
    return { created: await input.workbench.createDocument(document), notLinked };
  }
}

async function publishRoutine(input: RepoProposalInput, created: WorkbenchDocumentRef): Promise<string | undefined> {
  try {
    await input.workbench.submitDocument(created.id, created.version, created.revision, { routine: true, claimToken: input.claimToken });
    return undefined;
  } catch (error) {
    return input.redact(refusalOf(error));
  }
}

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
  const title = input.redact(input.request.title);
  const { created, notLinked } = await createForTicket(input, {
    projectId: input.projectId,
    kind: 'proposal',
    title,
    content: input.redact(proposalContent(input, doc, ids, pictures.problems)),
  });
  const held = notLinked !== undefined || mayHoldSecurityWork(input.ticket) || needsKevinsReview([input.request.decision]);
  const routineRefused = held ? undefined : await publishRoutine(input, created);
  const review = held || routineRefused !== undefined;
  if (review) await input.workbench.submitDocument(created.id, created.version, created.revision, notLinked === undefined ? { claimToken: input.claimToken } : {});
  if (!review) await input.digest.add({ docId: created.id, projectId: input.projectId, title });
  const pictureProblems = pictures.problems.map((line) => input.redact(line));
  return { kind: 'filed', docId: created.id, review, commit: doc.commit, blob: doc.blob, pictures: ids.size, pictureProblems, ...(notLinked === undefined ? {} : { notLinked }), ...(routineRefused === undefined ? {} : { routineRefused }) };
}

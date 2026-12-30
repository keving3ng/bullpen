import type { GitRunner } from './run.js';
import { errorMessage, isRecord } from '../errors.js';

export const MAX_REVIEWER_SUMMARY_CHARS = 500;
const SUBMISSION_URL_PART = '/self-deploys';

const GUARD_FILES: ReadonlySet<string> = new Set([
  'src/infra-branches.ts',
  'src/coordinator/side-branch.ts',
  'src/coordinator/workflow-triggers.ts',
  'src/coordinator/denied-paths.ts',
  'src/coordinator/docs-guard.ts',
  'src/coordinator/instruction-paths.ts',
  'src/coordinator/guarded-push.ts',
  'src/coordinator/guarded-delivery.ts',
  'src/coordinator/env.ts',
  'src/coordinator/git.ts',
  'src/clients/keg.ts',
  'src/clients/abortable-fetch.ts',
  'src/release/live-deploy.ts',
  'src/release/live-deploy-child.ts',
  'src/release/workspace.ts',
  'src/errors.ts',
  'src/selfdeploy/run.ts',
  'src/selfdeploy/infra-guard.ts',
  'src/selfdeploy/process.ts',
  'src/selfdeploy/submit.ts',
  'src/selfdeploy/reviewer-attestation.ts',
  'src/secrets.ts',
  'src/read-result.ts',
  'src/store/redact.ts',
  'src/release/create.ts',
  'src/release/run-as.ts',
  'web/tsconfig.json',
  'scripts/build-web.mjs',
]);
const TOKEN_LINE = 'github-token-infra-branches|INFRA_BRANCH_TOKEN_SECRET|branchToken|deniedPaths|guardedPush';
const REVIEWER_KEY_LINE = 'getReviewerKey|[Aa]ttest|keg-reviewer|REVIEWER_KEY';
const VAULT_LOGIN_LINE = 'BAO_ROLE_ID|BAO_SECRET_ID|baoRoleId|baoSecretIdFile|readSecretId|createSecretReader|auth/approle|/v1/kv/';
const PACKAGE_MANIFEST = 'package.json';
const CANNOT_REACH_THE_IMAGE = /^(?:src|web|test|scripts|docs)\/|^(?:eslint\.config\.mjs|knip\.json|LICENSE|[^/]+\.md)$/;
const CHANGES_WHAT_AN_IMPORT_LOADS = /(?:^|\/)node_modules(?:\/|$)|\/package\.json$/;
const SYMLINK_ENTRY = /^:(?:120000 \d{6}|\d{6} 120000) /;
const HARMLESS_MANIFEST_KEYS: ReadonlySet<string> = new Set(['name', 'version', 'description', 'license', 'private', 'engines']);
const HARMLESS_SCRIPTS: ReadonlySet<string> = new Set(['test', 'test:affected', 'test:linux', 'test:all', 'lint', 'knip', 'self-deploy', 'start']);
const SENDER_LINE = 'submitSelfDeploy|submitOrRefuse|createKegRequester|/self-deploys|SELF_DEPLOYS_(LIST_)?PATH';
const RAW_FETCH_LINE = `(^|[^.A-Za-z_'"/-])fetch([^A-Za-z_'"]|$)|globalThis\\.fetch`;
const RELEASE_PATHS = ['--', 'src/selfdeploy', 'src/release', ':(exclude)*.test.ts'];
const CHANGED_NAMES = ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv'];
const CHANGED_ENTRIES = ['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', '--no-textconv'];
const SOURCE_PATHS = ['--', 'src', ':(exclude)*.test.ts'];

async function namesIn(git: GitRunner, args: string[]): Promise<string[]> {
  return (await git(args)).split('\0').map((name) => name.trim()).filter((name) => name !== '');
}

function withoutHarmlessScripts(key: string, value: unknown): unknown {
  if (key !== 'scripts' || !isRecord(value)) return value;
  return Object.entries(value).filter(([name]) => !HARMLESS_SCRIPTS.has(name));
}

function partsThatShapeTheImage(manifest: string): string {
  const parsed: unknown = JSON.parse(manifest);
  if (!isRecord(parsed)) throw new Error('package.json is not an object');
  const shaping = Object.entries(parsed).filter(([key]) => !HARMLESS_MANIFEST_KEYS.has(key));
  return JSON.stringify(shaping.map(([key, value]) => [key, withoutHarmlessScripts(key, value)]));
}

async function manifestShapesTheImageAnew(git: GitRunner, live: string, commit: string): Promise<boolean> {
  const partsAt = async (ref: string): Promise<string> => partsThatShapeTheImage(await git(['show', `${ref}:${PACKAGE_MANIFEST}`]));
  return (await partsAt(live)) !== (await partsAt(commit));
}

async function shapesTheImage(git: GitRunner, live: string, commit: string, path: string): Promise<boolean> {
  if (GUARD_FILES.has(path) || CHANGES_WHAT_AN_IMPORT_LOADS.test(path)) return true;
  if (path === PACKAGE_MANIFEST) return manifestShapesTheImageAnew(git, live, commit);
  return !CANNOT_REACH_THE_IMAGE.test(path);
}

async function changedSymlinks(git: GitRunner, live: string, commit: string): Promise<string[]> {
  const fields = await namesIn(git, [...CHANGED_ENTRIES, live, commit]);
  return fields.filter((_, index) => SYMLINK_ENTRY.test(fields[index - 1] ?? ''));
}

export async function infraGuardChanges(git: GitRunner, live: string, commit: string): Promise<string[]> {
  const changed = await namesIn(git, [...CHANGED_NAMES, live, commit]);
  const linesMatching = (pattern: string, paths: string[]): Promise<string[]> => namesIn(git, [...CHANGED_NAMES, `-G${pattern}`, live, commit, ...paths]);
  const guarded: string[] = [];
  for (const path of changed) if (await shapesTheImage(git, live, commit, path)) guarded.push(path);
  const sensitiveLines = await linesMatching(`${TOKEN_LINE}|${SENDER_LINE}|${REVIEWER_KEY_LINE}|${VAULT_LOGIN_LINE}`, SOURCE_PATHS);
  const rawFetches = await linesMatching(RAW_FETCH_LINE, RELEASE_PATHS);
  const symlinks = await changedSymlinks(git, live, commit);
  return [...new Set([...guarded, ...symlinks, ...sensitiveLines, ...rawFetches])];
}

type LiveCommits = () => Promise<ReadonlyArray<string | undefined>>;

async function holdReason(git: GitRunner, liveCommits: LiveCommits, commit: string): Promise<string | undefined> {
  try {
    const known = await liveCommits();
    const bases = [...new Set(known.filter((base) => base !== undefined))];
    if (bases.length === 0 || known.includes(undefined)) return 'it cannot tell what is live, so it cannot see whether the code that protects the infra token or the reviewer key changed';
    const changes: string[] = [];
    for (const base of bases) changes.push(...(await infraGuardChanges(git, base, commit)));
    const guarded = [...new Set(changes)];
    return guarded.length === 0 ? undefined : `it changes the code that protects the infra token or the reviewer key: ${guarded.join(', ')}`;
  } catch (error) {
    return `it could not check the code that protects the infra token or the reviewer key (${errorMessage(error)})`;
  }
}

function isPost(input: Parameters<typeof fetch>[0], init: RequestInit | undefined): boolean {
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  return method.toUpperCase() === 'POST';
}

function submissionIn(input: Parameters<typeof fetch>[0], init: RequestInit | undefined): Record<string, unknown> | undefined {
  if (!isPost(input, init)) return undefined;
  if (typeof init?.body !== 'string') throw new Error('a release submission that cannot be read is not sent');
  const body: unknown = JSON.parse(init.body);
  if (isRecord(body) && typeof body['commit_sha'] === 'string' && 'reviewer_verdict' in body) return body;
  const url = input instanceof Request ? input.url : String(input);
  if (url.includes(SUBMISSION_URL_PART)) throw new Error('a release submission that cannot be read is not sent');
  return undefined;
}

export function holdForInfraGuard(send: typeof fetch, git: GitRunner, liveCommits: LiveCommits): typeof fetch {
  return async (input, init) => {
    const body = submissionIn(input, init);
    const reason = body === undefined ? undefined : await holdReason(git, liveCommits, String(body['commit_sha']));
    if (body === undefined || reason === undefined) return send(input, init);
    const summary = `needs Kevin: ${reason}. ${String(body['reviewer_summary'])}`.slice(0, MAX_REVIEWER_SUMMARY_CHARS);
    return send(input, { ...init, body: JSON.stringify({ ...body, reviewer_verdict: 'objected', reviewer_summary: summary, reviewer_attestation: undefined }) });
  };
}

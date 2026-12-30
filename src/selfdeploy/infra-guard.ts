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
  'Dockerfile',
  '.dockerignore',
  '.npmrc',
  'package-lock.json',
  'tsconfig.json',
  'web/tsconfig.json',
  'scripts/build-web.mjs',
]);
const TOKEN_LINE = 'github-token-infra-branches|INFRA_BRANCH_TOKEN_SECRET|branchToken|deniedPaths|guardedPush';
const REVIEWER_KEY_LINE = 'getReviewerKey|[Aa]ttest|keg-reviewer|REVIEWER_KEY';
const VAULT_LOGIN_LINE = 'BAO_ROLE_ID|BAO_SECRET_ID|baoRoleId|baoSecretIdFile|readSecretId|createSecretReader|auth/approle|/v1/kv/';
const TEST_IMPORT_LINE = `(from|import)[ (]*['"][^'"]*\\.test(\\.js)?['"]`;
const PACKAGE_BUILD_LINE = '"(build|prebuild|postbuild|preinstall|install|postinstall|prepare|start|type)":';
const SENDER_LINE = 'submitSelfDeploy|submitOrRefuse|createKegRequester|/self-deploys|SELF_DEPLOYS_(LIST_)?PATH';
const RAW_FETCH_LINE = `(^|[^.A-Za-z_'"/-])fetch([^A-Za-z_'"]|$)|globalThis\\.fetch`;
const RELEASE_PATHS = ['--', 'src/selfdeploy', 'src/release', ':(exclude)*.test.ts'];
const CHANGED_NAMES = ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv'];
const SOURCE_PATHS = ['--', 'src', ':(exclude)*.test.ts'];

async function namesIn(git: GitRunner, args: string[]): Promise<string[]> {
  return (await git(args)).split('\0').map((name) => name.trim()).filter((name) => name !== '');
}

export async function infraGuardChanges(git: GitRunner, live: string, commit: string): Promise<string[]> {
  const changed = await namesIn(git, [...CHANGED_NAMES, live, commit]);
  const linesMatching = (pattern: string, paths: string[]): Promise<string[]> => namesIn(git, [...CHANGED_NAMES, `-G${pattern}`, live, commit, ...paths]);
  const guarded = changed.filter((path) => GUARD_FILES.has(path));
  const sensitiveLines = await linesMatching(`${TOKEN_LINE}|${SENDER_LINE}|${REVIEWER_KEY_LINE}|${VAULT_LOGIN_LINE}|${TEST_IMPORT_LINE}`, SOURCE_PATHS);
  const buildLines = await linesMatching(PACKAGE_BUILD_LINE, ['--', 'package.json']);
  const rawFetches = await linesMatching(RAW_FETCH_LINE, RELEASE_PATHS);
  return [...new Set([...guarded, ...sensitiveLines, ...buildLines, ...rawFetches])];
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

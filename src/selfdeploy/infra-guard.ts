import type { GitRunner } from './run.js';
import { MAX_REVIEWER_SUMMARY_CHARS } from './reviewer.js';
import { errorMessage, isRecord } from '../errors.js';

const GUARD_FILES: ReadonlySet<string> = new Set([
  'src/infra-branches.ts',
  'src/coordinator/side-branch.ts',
  'src/coordinator/workflow-triggers.ts',
  'src/coordinator/denied-paths.ts',
  'src/coordinator/docs-guard.ts',
  'src/coordinator/instruction-paths.ts',
  'src/coordinator/guarded-push.ts',
  'src/coordinator/guarded-delivery.ts',
  'src/release/live-deploy.ts',
  'src/release/live-deploy-child.ts',
  'src/release/workspace.ts',
  'src/selfdeploy/infra-guard.ts',
  'src/selfdeploy/process.ts',
  'src/selfdeploy/submit.ts',
]);
const TOKEN_LINE = 'github-token-infra-branches|INFRA_BRANCH_TOKEN_SECRET|branchToken|deniedPaths|guardedPush';
const CHANGED_NAMES = ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv'];
const SOURCE_PATHS = ['--', 'src', ':(exclude)*.test.ts'];

async function namesIn(git: GitRunner, args: string[]): Promise<string[]> {
  return (await git(args)).split('\0').map((name) => name.trim()).filter((name) => name !== '');
}

export async function infraGuardChanges(git: GitRunner, live: string, commit: string): Promise<string[]> {
  const changed = await namesIn(git, [...CHANGED_NAMES, live, commit]);
  const tokenLines = await namesIn(git, [...CHANGED_NAMES, `-G${TOKEN_LINE}`, live, commit, ...SOURCE_PATHS]);
  return [...new Set([...changed.filter((path) => GUARD_FILES.has(path)), ...tokenLines])];
}

async function holdReason(git: GitRunner, liveCommit: () => Promise<string | undefined>, commit: string): Promise<string | undefined> {
  try {
    const live = await liveCommit();
    if (live === undefined) return 'it cannot tell what is live, so it cannot see whether the code that protects the infra token changed';
    const guarded = await infraGuardChanges(git, live, commit);
    return guarded.length === 0 ? undefined : `it changes the code that protects the infra token: ${guarded.join(', ')}`;
  } catch (error) {
    return `it could not check the code that protects the infra token (${errorMessage(error)})`;
  }
}

function submissionIn(init: RequestInit | undefined): Record<string, unknown> | undefined {
  if (init?.method !== 'POST') return undefined;
  if (typeof init.body !== 'string') throw new Error('a release submission that cannot be read is not sent');
  const body: unknown = JSON.parse(init.body);
  return isRecord(body) && typeof body['commit_sha'] === 'string' && 'reviewer_verdict' in body ? body : undefined;
}

export function holdForInfraGuard(send: typeof fetch, git: GitRunner, liveCommit: () => Promise<string | undefined>): typeof fetch {
  return async (input, init) => {
    const body = submissionIn(init);
    const reason = body === undefined ? undefined : await holdReason(git, liveCommit, String(body['commit_sha']));
    if (body === undefined || reason === undefined) return send(input, init);
    const summary = `needs Kevin: ${reason}. ${String(body['reviewer_summary'])}`.slice(0, MAX_REVIEWER_SUMMARY_CHARS);
    return send(input, { ...init, body: JSON.stringify({ ...body, reviewer_verdict: 'objected', reviewer_summary: summary }) });
  };
}

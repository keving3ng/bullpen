import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { deliveryModeOf, deniedPathsOf, gitIdentityOf, hasGuardedPush, prBranchFor, revertBranchFor } from '../config.js';
import { isRevertSubject } from '../release/plan.js';
import type { ClaudeRunner } from '../selfdeploy/reviewer.js';
import { returnedReview } from './returned-review.js';
import type { GitIdentity, ProjectConfig } from '../config.js';
import { repoSlugOf } from '../clients/github-pulls.js';
import type { GitHubPullOpener } from '../clients/github-pulls.js';
import type { WorkbenchTicket } from '../clients/workbench.js';
import type { EventKind } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { errorMessage } from '../errors.js';
import { MAX_NAMED_PATHS } from './docs-guard.js';
import type { ClaimConfirmation } from './claim-lease.js';
import { buildHardenedGitAuthEnv } from './env.js';
import type { Decision } from './finalize.js';
import { UNCONFIRMED_CLAIM } from './guarded-push.js';
import type { GuardedPushInput, GuardedPushOutcome, PushIntent } from './guarded-push.js';
import { BASE_REF } from './worktree.js';
import type { GitRunner } from './worktree.js';

const MAIN_HEAD_REF = 'refs/heads/main';
const GUARDED_BUNDLE_NAME = 'guarded-push.bundle';

type DoneDecision = Extract<Decision, { kind: 'done' }>;

const PUSH_FAILED = 'git push to ';

export interface GuardedRun {
  runId: string;
  ticketId: string;
  project: ProjectConfig;
  ticket: WorkbenchTicket | undefined;
  recordedTicket: () => Promise<WorkbenchTicket>;
  worktreeDir: string;
  runDir: string;
  repoDir: string;
  heldBranch: string;
  returnedBundle?: string | undefined;
  coordGit: GitRunner;
  record: (kind: EventKind, payload: Record<string, unknown>) => void;
  confirmClaim: () => Promise<ClaimConfirmation>;
  beforePush: (push: PushIntent) => void;
  afterFailedPush?: {
    didNotLand: (failure: FailedPush) => Promise<boolean>;
    nothingLanded: () => void;
  };
}

export interface FailedPush {
  intent: PushIntent;
  message: string;
}

export interface GuardedDeliveryHost {
  redactor: Redactor;
  push: (input: GuardedPushInput) => Promise<GuardedPushOutcome>;
  trustedGit: GitRunner;
  opener: GitHubPullOpener | undefined;
  githubToken: (project: ProjectConfig) => Promise<string>;
  gitIdentity: GitIdentity;
  reviewRunner: () => Promise<ClaudeRunner>;
  branchToken: () => Promise<string>;
  lastSidePush: (ticketId: string, branch: string) => string | undefined;
  checkParentDir: () => string;
  withRepoLock: <T>(repoDir: string, operation: () => Promise<T>) => Promise<T>;
}

function heldBundlePath(host: GuardedDeliveryHost, run: GuardedRun): string {
  return join(host.checkParentDir(), `held-${run.ticketId}-${run.runId}.bundle`);
}

function workLocation(run: GuardedRun): string {
  return run.returnedBundle === undefined ? 'in its worktree only' : `only in the bundle it returned, ${run.returnedBundle}`;
}

async function holdCommit(host: GuardedDeliveryHost, run: GuardedRun, commit: string): Promise<string> {
  if (run.returnedBundle !== undefined) {
    const held = heldBundlePath(host, run);
    return `the commit is kept only as Bullpen's own bundle ${existsSync(held) ? held : run.returnedBundle}`;
  }
  const branch = run.heldBranch;
  const git = run.coordGit;
  const result = await host.withRepoLock(run.repoDir, () => git(['branch', '--force', branch, commit], run.repoDir));
  if (result.code === 0) {
    const bundle = heldBundlePath(host, run);
    const where = hasGuardedPush(run.project) && existsSync(bundle) ? ` and as Bullpen's own bundle ${bundle}` : '';
    return `the commit is kept only in Bullpen's local clone of ${run.project.name} as branch ${branch}${where}`;
  }
  run.record('error', { runId: run.runId, stage: 'guarded_push', message: `could not keep ${commit} as ${branch} (exit ${result.code})` });
  return `Bullpen could not keep it as a local branch (git exit ${result.code})`;
}

async function prModeBranch(run: GuardedRun): Promise<string> {
  const log = await run.coordGit(['log', '--format=%s', `${BASE_REF}..HEAD`], run.worktreeDir);
  if (log.code !== 0) throw new Error(`git log of the run's commits failed (exit ${log.code})`);
  const subjects = log.stdout.split('\n').filter((subject) => subject !== '');
  return subjects.length > 0 && subjects.every(isRevertSubject) ? revertBranchFor(run.ticketId) : prBranchFor(run.ticketId);
}

export async function pushGuarded(host: GuardedDeliveryHost, run: GuardedRun, decision: DoneDecision): Promise<Decision> {
  const pr = deliveryModeOf(run.project) === 'pr';
  const slug = repoSlugOf(run.project.repo);
  if (pr && (host.opener === undefined || slug === undefined)) {
    return { kind: 'blocked', reason: `denied paths: Bullpen cannot open a pull request for ${run.project.repo}, so it pushed nothing; the run's work is ${workLocation(run)}` };
  }
  let token: string;
  let checkParentDir: string;
  let branch: string;
  try {
    branch = pr ? await prModeBranch(run) : prBranchFor(run.ticketId);
    token = await host.githubToken(run.project);
    checkParentDir = host.checkParentDir();
  } catch (error) {
    return { kind: 'blocked', reason: `denied paths: Bullpen could not set up its check (commit list, GitHub token or check dir), so it pushed nothing (${errorMessage(error)})` };
  }
  const side = run.project.sideBranch === true;
  const claim = await run.confirmClaim();
  if (claim === 'lost') return { kind: 'lost_claim' };
  if (claim === 'unconfirmed') {
    return { kind: 'blocked', reason: `denied paths: ${UNCONFIRMED_CLAIM}, so it pushed nothing; the run's work is ${workLocation(run)}` };
  }
  const review = run.returnedBundle === undefined ? undefined : returnedReview({ project: run.project.name, ticketId: run.ticketId, ticket: run.ticket, recordedTicket: run.recordedTicket, runner: host.reviewRunner, noted: (findings) => run.record('warn', { runId: run.runId, stage: 'returned_review', findings }) });
  let attempted: PushIntent | undefined;
  let mayHaveLanded = false;
  const send = (): Promise<GuardedPushOutcome> => host.push({
    coordGit: run.coordGit,
    trustedGit: host.trustedGit,
    worktreeDir: run.worktreeDir,
    bundlePath: join(run.runDir, GUARDED_BUNDLE_NAME),
    checkParentDir,
    repoUrl: run.project.repo,
    authEnv: buildHardenedGitAuthEnv(token, checkParentDir),
    targetRef: pr || side ? `refs/heads/${branch}` : MAIN_HEAD_REF,
    ...(side ? { sideBranch: { pushAuthEnv: async () => buildHardenedGitAuthEnv(await host.branchToken(), checkParentDir), lastPushed: host.lastSidePush(run.ticketId, branch) } } : {}),
    deniedPatterns: deniedPathsOf(run.project),
    returnedBundlePath: run.returnedBundle,
    returnedOwner: { ticket: run.ticketId, identity: gitIdentityOf(run.project, host.gitIdentity) },
    heldBundlePath: heldBundlePath(host, run),
    beforePush: (push) => {
      const intent = pr ? { ...push, branch } : push;
      run.beforePush(intent);
      attempted = intent;
    },
    confirmClaim: run.confirmClaim,
    review,
  });
  const pushOnce = async (): Promise<GuardedPushOutcome> => {
    attempted = undefined;
    const sent = await send();
    const check = run.afterFailedPush;
    if (sent.kind !== 'failed' || attempted === undefined || check === undefined) return sent;
    if (!(await check.didNotLand({ intent: attempted, message: sent.message }))) mayHaveLanded = true;
    else if (!mayHaveLanded) check.nothingLanded();
    return sent;
  };
  let outcome = await pushOnce();
  if (review !== undefined && outcome.kind === 'failed' && outcome.message.startsWith(PUSH_FAILED)) outcome = await pushOnce();
  if (outcome.kind === 'lost_claim') return { kind: 'lost_claim' };
  if (outcome.kind === 'denied') {
    const held = await holdCommit(host, run, outcome.commit);
    const named = outcome.matches.slice(0, MAX_NAMED_PATHS).join(', ');
    const more = outcome.matches.length > MAX_NAMED_PATHS ? ` and ${outcome.matches.length - MAX_NAMED_PATHS} more` : '';
    run.record('warn', { runId: run.runId, stage: 'denied_paths', commit: outcome.commit, paths: outcome.matches.slice(0, MAX_NAMED_PATHS), count: outcome.matches.length });
    return {
      kind: 'blocked',
      cause: 'user_input',
      reason: `denied paths: commit ${outcome.commit} changes ${outcome.matches.length} path(s) no agent may change: ${named}${more}. Bullpen did not push it; ${held}. Kevin must review`,
    };
  }
  if (outcome.kind === 'failed') {
    const held = outcome.commit === undefined ? `the run's work is ${workLocation(run)}` : await holdCommit(host, run, outcome.commit);
    run.record('error', { runId: run.runId, stage: 'guarded_push', message: outcome.message });
    return { kind: 'blocked', reason: `denied paths check: Bullpen did not push the run's work (${outcome.message}); ${held}` };
  }
  if (run.returnedBundle !== undefined) rmSync(run.returnedBundle, { force: true });
  return publishPushed(host, run, decision, { commit: outcome.commit, base: outcome.base, count: outcome.paths.length, branch }, token);
}

export async function publishEarlierPush(host: GuardedDeliveryHost, run: GuardedRun, decision: DoneDecision, pushed: PushIntent): Promise<Decision> {
  try {
    return await publishPushed(host, run, decision, pushed, await host.githubToken(run.project));
  } catch (error) {
    return { kind: 'blocked', reason: `denied paths check passed and Bullpen pushed ${pushed.commit}, but could not finish delivering it: ${errorMessage(error)}` };
  }
}

function reviewOnSideBranch(run: GuardedRun, decision: DoneDecision, commit: string): Decision {
  const branch = prBranchFor(run.ticketId);
  const slug = repoSlugOf(run.project.repo);
  const compare = slug === undefined ? run.project.repo : `https://github.com/${slug.owner}/${slug.repo}/compare/main...${branch}`;
  return {
    kind: 'blocked',
    cause: 'user_input',
    reason: `The change is on the side branch ${branch}, not on main and not deployed. Merging it is yours.\nDetails: commit ${commit}, ${compare}\n\n${decision.result.summary}`,
  };
}

async function publishPushed(host: GuardedDeliveryHost, run: GuardedRun, decision: DoneDecision, pushed: PushIntent, token: string): Promise<Decision> {
  const pr = deliveryModeOf(run.project) === 'pr';
  const slug = repoSlugOf(run.project.repo);
  const branch = pushed.branch ?? prBranchFor(run.ticketId);
  const side = run.project.sideBranch === true;
  run.record('deploy', { runId: run.runId, stage: 'guarded_push', commit: pushed.commit, target: pr || side ? branch : 'main', count: pushed.count });
  if (side) return reviewOnSideBranch(run, decision, pushed.commit);
  const evidence = { ...decision.result.evidence, commit: pushed.commit, release_id: pushed.commit };
  if (!pr || slug === undefined || host.opener === undefined) {
    return { kind: 'done', result: { ...decision.result, evidence: { ...evidence, health: 'pushed to main by Bullpen after the denied-paths check' } } };
  }
  try {
    const claimBeforePull = await run.confirmClaim();
    if (claimBeforePull === 'lost') return { kind: 'lost_claim' };
    if (claimBeforePull === 'unconfirmed') throw new Error(UNCONFIRMED_CLAIM);
    const title = `${run.ticketId}: ${run.ticket?.title ?? 'Bullpen change'}`;
    const body = host.redactor.redact(`${decision.result.summary}\n\nPushed by Bullpen after its denied-paths check (${pushed.count} changed path(s), none denied).`);
    const opened = await host.opener.open(slug, branch, host.redactor.redact(title), body, token);
    return { kind: 'done', result: { ...decision.result, evidence: { ...evidence, url: opened.url, health: 'pr opened by Bullpen after the denied-paths check' } } };
  } catch (error) {
    return { kind: 'blocked', reason: `denied paths check passed and Bullpen pushed ${branch} (${pushed.commit}), but could not open its pull request: ${errorMessage(error)}; Kevin can open it` };
  }
}

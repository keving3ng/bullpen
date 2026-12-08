import { join } from 'node:path';
import type { Sandbox } from '../config.js';

export interface RunPaths {
  runDir: string;
  /** The coordinator's per-run HOME (coord-owned, removed with the run dir); CLAUDE_CONFIG_DIR is `.claude` in it. */
  homeDir: string;
  resultFile: string;
  kegTokenFile: string;
  /** `${data}/run/<runId>/reviewer-auth`: the self-deploy reviewer's Claude credential (bullpen runs only; root-written, coord-owned, untrusted-readable). */
  reviewerAuthFile: string;
  /** `${data}/run/<runId>/self-deploy.json`: where `npm run self-deploy` records Keg's id (coord-written, untrusted). */
  selfDeployFile: string;
  repoDir: string;
  /** `${data}/repos/<project>--<ticket>`: the run's own directory, holding its project worktree and jonas-config copy; removed at run end. */
  workDir: string;
  /** The project worktree, `<workDir>/<project>`: the coordinator's cwd. */
  worktreeDir: string;
  /** The run's own detached jonas-config worktree, `<workDir>/jonas-config`: the coordinator's `../jonas-config`. */
  toolWorktreeDir: string;
}

/** `${data}/run`: root-owned, traversable but not listable, so a coordinator cannot enumerate other runs. */
export const RUNS_DIR_MODE = 0o711;
/** `${data}/run/<runId>`: owned by coord, private to it. */
export const RUN_DIR_MODE = 0o700;
/** Coord-owned directories (`${data}/repos`, a run's `home`): private to coord (and root). */
export const COORD_DIR_MODE = 0o700;
/** `${data}/run/<runId>/keg-token`: owned by coord, deleted at run end. */
export const KEG_TOKEN_FILE_MODE = 0o600;
/** `${data}/run/<runId>/reviewer-auth`: owned by coord, deleted with the run dir. */
export const REVIEWER_AUTH_FILE_MODE = 0o600;

/** `${data}/guarded-repos` (BULLPEN-62): owned by the guarded user, private to it; never written by normal coordinators. */
export const GUARDED_REPOS_DIR_MODE = 0o700;

const GUARDED_REPOS_DIR_NAME = 'guarded-repos';
const PROTOTYPE_REPOS_DIR_NAME = 'proto-repos';
const SEED_BUNDLE_NAME = 'main.bundle';
const TOOL_SEED_BUNDLE_NAME = 'jonas-config-main.bundle';
const RESULT_FILE_NAME = 'result.json';
const REPOS_DIR_NAME = 'repos';
const RUN_DIR_NAME = 'run';
const RUN_HOME_DIR_NAME = 'home';
const KEG_TOKEN_FILE_NAME = 'keg-token';
const REVIEWER_AUTH_FILE_NAME = 'reviewer-auth';
const SELF_DEPLOY_FILE_NAME = 'self-deploy.json';

export function reposDirFor(dataDir: string): string {
  return join(dataDir, REPOS_DIR_NAME);
}

/**
 * `${data}/guarded-repos` (BULLPEN-62): the clones and work dirs of denied_paths projects, owned by the guarded user.
 * Separate from `${data}/repos` (normal coordinators and the jonas-config tool cache), so neither side can write the
 * other's git state.
 */
export function guardedReposDirFor(dataDir: string): string {
  return join(dataDir, GUARDED_REPOS_DIR_NAME);
}

/** `${data}/proto-repos`: the clones, work dirs and tool cache of prototype coordinators, owned by the prototype user. */
export function prototypeReposDirFor(dataDir: string): string {
  return join(dataDir, PROTOTYPE_REPOS_DIR_NAME);
}

/** The repos dir a project's clone and work dirs live in, by sandbox. */
export function reposDirOf(dataDir: string, sandbox: Sandbox): string {
  if (sandbox === 'guarded') return guardedReposDirFor(dataDir);
  return sandbox === 'prototype' ? prototypeReposDirFor(dataDir) : reposDirFor(dataDir);
}

/** `${data}/run/<runId>/main.bundle`: the project's main as Bullpen fetched it, the clone's only source (no token in its dir). */
export function seedBundleFor(runDir: string): string {
  return join(runDir, SEED_BUNDLE_NAME);
}

/** `${data}/run/<runId>/jonas-config-main.bundle`: jonas-config's main as Bullpen fetched it, for the tool cache. */
export function toolSeedBundleFor(runDir: string): string {
  return join(runDir, TOOL_SEED_BUNDLE_NAME);
}

const TOOL_REPO_NAME = 'jonas-config';

/** The shared jonas-config clone: a fetch cache only, never reset or run from (each run has its own worktree of it). */
export function toolRepoDirFor(dataDir: string, sandbox: Sandbox = 'coord'): string {
  return join(reposDirOf(dataDir, sandbox), TOOL_REPO_NAME);
}

/** The project worktree inside a run's work dir (cwd of the coordinator). */
export function projectWorktreeDirIn(workDir: string, project: string): string {
  return join(workDir, project);
}

/** The per-run jonas-config worktree inside a run's work dir, so `../jonas-config/scripts/keg` resolves from the project worktree. */
export function toolWorktreeDirIn(workDir: string): string {
  return join(workDir, TOOL_REPO_NAME);
}

export function runsDirFor(dataDir: string): string {
  return join(dataDir, RUN_DIR_NAME);
}

export function repoDirFor(dataDir: string, project: string): string {
  return join(reposDirFor(dataDir), project);
}

export function runDirFor(dataDir: string, runId: string): string {
  return join(runsDirFor(dataDir), runId);
}

export function kegTokenFileFor(dataDir: string, runId: string): string {
  return join(runDirFor(dataDir, runId), KEG_TOKEN_FILE_NAME);
}

export function reviewerAuthFileFor(dataDir: string, runId: string): string {
  return join(runDirFor(dataDir, runId), REVIEWER_AUTH_FILE_NAME);
}

export function selfDeployFileFor(dataDir: string, runId: string): string {
  return join(runDirFor(dataDir, runId), SELF_DEPLOY_FILE_NAME);
}

/** `sandbox` picks the repos dir the clone and work dir live under (reposDirOf). */
export function runPaths(dataDir: string, project: string, ticketId: string, runId: string, sandbox: Sandbox = 'coord'): RunPaths {
  const runDir = runDirFor(dataDir, runId);
  const reposDir = reposDirOf(dataDir, sandbox);
  const workDir = join(reposDir, `${project}--${ticketId}`);
  return {
    runDir,
    homeDir: join(runDir, RUN_HOME_DIR_NAME),
    resultFile: join(runDir, RESULT_FILE_NAME),
    kegTokenFile: kegTokenFileFor(dataDir, runId),
    reviewerAuthFile: reviewerAuthFileFor(dataDir, runId),
    selfDeployFile: selfDeployFileFor(dataDir, runId),
    repoDir: join(reposDir, project),
    workDir,
    worktreeDir: projectWorktreeDirIn(workDir, project),
    toolWorktreeDir: toolWorktreeDirIn(workDir),
  };
}

export function coordinatorAgent(project: string, ticketId: string): string {
  return `bullpen-coord-${project}-${ticketId}`;
}

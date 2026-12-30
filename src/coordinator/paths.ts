import { join } from 'node:path';
import type { Sandbox } from '../config.js';

export interface RunPaths {
  runDir: string;
  homeDir: string;
  resultFile: string;
  kegTokenFile: string;
  reviewerAuthFile: string;
  selfDeployFile: string;
  repoDir: string;
  toolRepoDir: string;
  ownClonesDir: string | undefined;
  tmpDir: string | undefined;
  workDir: string;
  worktreeDir: string;
  toolWorktreeDir: string;
}

export const RUNS_DIR_MODE = 0o711;
export const RUN_DIR_MODE = 0o700;
export const COORD_DIR_MODE = 0o700;
export const KEG_TOKEN_FILE_MODE = 0o600;
export const REVIEWER_AUTH_FILE_MODE = 0o600;

export const GUARDED_REPOS_DIR_MODE = 0o700;
export const WORK_ROOT_MODE = 0o711;
export const SAVED_WORK_DIR_MODE = 0o700;

const GUARDED_REPOS_DIR_NAME = 'guarded-repos';
const PROTOTYPE_REPOS_DIR_NAME = 'proto-repos';
const WORK_ROOT_NAME = 'work';
const SAVED_WORK_DIR_NAME = 'saved-work';
const OWN_CLONES_DIR_NAME = '.clones';
const RUN_TMP_DIR_NAME = 'tmp';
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

export function guardedReposDirFor(dataDir: string): string {
  return join(dataDir, GUARDED_REPOS_DIR_NAME);
}

export function prototypeReposDirFor(dataDir: string): string {
  return join(dataDir, PROTOTYPE_REPOS_DIR_NAME);
}

export function workRootFor(dataDir: string): string {
  return join(dataDir, WORK_ROOT_NAME);
}

export function savedWorkDirFor(dataDir: string): string {
  return join(dataDir, SAVED_WORK_DIR_NAME);
}

export function ownRepoDirIn(workDir: string, project: string): string {
  return join(workDir, OWN_CLONES_DIR_NAME, project);
}

export function reposDirOf(dataDir: string, sandbox: Sandbox): string {
  if (sandbox === 'guarded') return guardedReposDirFor(dataDir);
  return sandbox === 'prototype' ? prototypeReposDirFor(dataDir) : reposDirFor(dataDir);
}

export function seedBundleFor(runDir: string): string {
  return join(runDir, SEED_BUNDLE_NAME);
}

export function toolSeedBundleFor(runDir: string): string {
  return join(runDir, TOOL_SEED_BUNDLE_NAME);
}

const TOOL_REPO_NAME = 'jonas-config';

export function toolRepoDirFor(dataDir: string, sandbox: Sandbox = 'coord'): string {
  return join(reposDirOf(dataDir, sandbox), TOOL_REPO_NAME);
}

export function projectWorktreeDirIn(workDir: string, project: string): string {
  return join(workDir, project);
}

export function toolWorktreeDirIn(workDir: string): string {
  return join(workDir, TOOL_REPO_NAME);
}

export function setAsideDirFor(workDir: string, runId: string): string {
  return `${workDir}.kept-${runId}`;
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

export function runPaths(dataDir: string, project: string, ticketId: string, runId: string, sandbox: Sandbox = 'coord', isSlotRun = false): RunPaths {
  const runDir = runDirFor(dataDir, runId);
  const isOwn = isSlotRun && sandbox === 'coord';
  const reposDir = isOwn ? workRootFor(dataDir) : reposDirOf(dataDir, sandbox);
  const workDir = join(reposDir, `${project}--${ticketId}`);
  return {
    runDir,
    homeDir: join(runDir, RUN_HOME_DIR_NAME),
    resultFile: join(runDir, RESULT_FILE_NAME),
    kegTokenFile: kegTokenFileFor(dataDir, runId),
    reviewerAuthFile: reviewerAuthFileFor(dataDir, runId),
    selfDeployFile: selfDeployFileFor(dataDir, runId),
    repoDir: isOwn ? ownRepoDirIn(workDir, project) : join(reposDir, project),
    toolRepoDir: isOwn ? ownRepoDirIn(workDir, TOOL_REPO_NAME) : toolRepoDirFor(dataDir, sandbox),
    ownClonesDir: isOwn ? join(workDir, OWN_CLONES_DIR_NAME) : undefined,
    tmpDir: isOwn ? join(runDir, RUN_TMP_DIR_NAME) : undefined,
    workDir,
    worktreeDir: projectWorktreeDirIn(workDir, project),
    toolWorktreeDir: toolWorktreeDirIn(workDir),
  };
}

export function coordinatorAgent(project: string, ticketId: string): string {
  return `bullpen-coord-${project}-${ticketId}`;
}

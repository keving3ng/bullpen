import { join } from 'node:path';

export interface RunPaths {
  runDir: string;
  /** The coordinator's per-run HOME (coord-owned, removed with the run dir); CLAUDE_CONFIG_DIR is `.claude` in it. */
  homeDir: string;
  resultFile: string;
  kegTokenFile: string;
  repoDir: string;
  worktreeDir: string;
}

/** `${data}/run`: root-owned, traversable but not listable, so a coordinator cannot enumerate other runs. */
export const RUNS_DIR_MODE = 0o711;
/** `${data}/run/<runId>`: owned by coord, private to it. */
export const RUN_DIR_MODE = 0o700;
/** Coord-owned directories (`${data}/repos`, a run's `home`): private to coord (and root). */
export const COORD_DIR_MODE = 0o700;
/** `${data}/run/<runId>/keg-token`: owned by coord, deleted at run end. */
export const KEG_TOKEN_FILE_MODE = 0o600;

const RESULT_FILE_NAME = 'result.json';
const REPOS_DIR_NAME = 'repos';
const RUN_DIR_NAME = 'run';
const RUN_HOME_DIR_NAME = 'home';
const KEG_TOKEN_FILE_NAME = 'keg-token';

export function reposDirFor(dataDir: string): string {
  return join(dataDir, REPOS_DIR_NAME);
}

const TOOL_REPO_NAME = 'jonas-config';

/** The tool-only jonas-config checkout, sibling of every project clone so `../jonas-config/scripts/keg` resolves. */
export function toolRepoDirFor(dataDir: string): string {
  return join(reposDirFor(dataDir), TOOL_REPO_NAME);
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

export function runPaths(dataDir: string, project: string, ticketId: string, runId: string): RunPaths {
  const runDir = runDirFor(dataDir, runId);
  return {
    runDir,
    homeDir: join(runDir, RUN_HOME_DIR_NAME),
    resultFile: join(runDir, RESULT_FILE_NAME),
    kegTokenFile: kegTokenFileFor(dataDir, runId),
    repoDir: repoDirFor(dataDir, project),
    worktreeDir: join(reposDirFor(dataDir), `${project}--${ticketId}`),
  };
}

export function coordinatorAgent(project: string, ticketId: string): string {
  return `bullpen-coord-${project}-${ticketId}`;
}

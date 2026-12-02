import { join } from 'node:path';

export interface RunPaths {
  runDir: string;
  resultFile: string;
  kegTokenFile: string;
  repoDir: string;
  worktreeDir: string;
}

const RESULT_FILE_NAME = 'result.json';
const KEG_TOKEN_FILE_NAME = 'keg-token';

export function repoDirFor(dataDir: string, project: string): string {
  return join(dataDir, 'repos', project);
}

export function runDirFor(dataDir: string, runId: string): string {
  return join(dataDir, 'run', runId);
}

export function kegTokenFileFor(dataDir: string, runId: string): string {
  return join(runDirFor(dataDir, runId), KEG_TOKEN_FILE_NAME);
}

export function runPaths(dataDir: string, project: string, ticketId: string, runId: string): RunPaths {
  const runDir = runDirFor(dataDir, runId);
  return {
    runDir,
    resultFile: join(runDir, RESULT_FILE_NAME),
    kegTokenFile: kegTokenFileFor(dataDir, runId),
    repoDir: repoDirFor(dataDir, project),
    worktreeDir: join(dataDir, 'repos', `${project}--${ticketId}`),
  };
}

export function coordinatorAgent(project: string, ticketId: string): string {
  return `bullpen-coord-${project}-${ticketId}`;
}

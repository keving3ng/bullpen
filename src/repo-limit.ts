import { BECKWITH } from './coordinator/reporter/launchers.js';

export function overallFull(activeRuns: number, runCeiling: number): boolean {
  return activeRuns >= runCeiling;
}

export function repoFull(project: string, activeProjects: readonly string[], runCeiling: number): boolean {
  const running = activeProjects.filter((name) => name === project).length;
  return running >= runCeiling;
}

export function localRuns<Run extends { server: string }>(runs: readonly Run[]): Run[] {
  return runs.filter((run) => run.server !== BECKWITH);
}

export function overallFull(activeRuns: number, runCeiling: number): boolean {
  return activeRuns >= runCeiling;
}

export function repoFull(project: string, activeProjects: readonly string[], runCeiling: number): boolean {
  const running = activeProjects.filter((name) => name === project).length;
  return running >= runCeiling;
}

export function localRuns<Run extends { onBeckwith?: true }>(runs: readonly Run[]): Run[] {
  return runs.filter((run) => run.onBeckwith !== true);
}

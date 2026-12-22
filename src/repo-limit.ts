/**
 * BULLPEN-298: how many runs one repo may hold at once. The bullpen repo keeps one: Keg allows one self-deploy in flight
 * and a run awaiting Keg's outcome holds its repo. Every other repo uses the configured per-repo limit (BULLPEN_PER_REPO_RUNS).
 */
export const SELF_DEPLOY_PROJECT = 'bullpen';
const SELF_DEPLOY_RUN_LIMIT = 1;

/**
 * BULLPEN-305: the per-repo limit in force now. It follows the run ceiling (the process limit in force now, see
 * currentRunCeiling) and never exceeds the configured per-repo value, so raising the ceiling raises it too.
 */
export function effectivePerRepoRuns(configured: number, ceiling: number): number {
  return Math.min(configured, ceiling);
}

export function repoRunLimit(project: string, perRepoRuns: number): number {
  return project === SELF_DEPLOY_PROJECT ? SELF_DEPLOY_RUN_LIMIT : perRepoRuns;
}

/** True when `activeProjects` (one entry per running run) already fills the repo's limit. */
export function repoFull(project: string, activeProjects: readonly string[], perRepoRuns: number): boolean {
  const running = activeProjects.filter((name) => name === project).length;
  return running >= repoRunLimit(project, perRepoRuns);
}

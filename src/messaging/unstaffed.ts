import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { listPrototypes } from '../store/prototypes.js';
import type { UnstaffedProject } from './brief.js';

const ACTIVE_PROTOTYPE_STATE = 'active';

/** Workbench project ids some worker runs: every configured project and every active prototype. */
function staffedWorkbenchProjects(db: DatabaseSync, projects: readonly Pick<ProjectConfig, 'workbenchProject'>[]): Set<string> {
  const configured = projects.map((project) => project.workbenchProject);
  const prototypes = listPrototypes(db)
    .filter((prototype) => prototype.state === ACTIVE_PROTOTYPE_STATE)
    .map((prototype) => prototype.workbenchProject);
  return new Set([...configured, ...prototypes]);
}

/**
 * BULLPEN-93: Ready tickets in Workbench projects no configured project or active prototype works on, so none waits
 * unseen. A project whose Ready list cannot be read is left out; the others are still listed.
 */
export async function listUnstaffedReady(
  workbench: Pick<WorkbenchClient, 'listProjects' | 'listReady'>,
  db: DatabaseSync,
  projects: readonly Pick<ProjectConfig, 'workbenchProject'>[],
): Promise<UnstaffedProject[]> {
  const staffed = staffedWorkbenchProjects(db, projects);
  const unstaffed = (await workbench.listProjects()).filter((project) => !staffed.has(project.id));
  const counts = await Promise.allSettled(unstaffed.map(async (project) => ({ name: project.name, count: (await workbench.listReady(project.id)).length })));
  const read = counts.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  return read.filter((project) => project.count > 0);
}

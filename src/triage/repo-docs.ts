import { join } from 'node:path';
import type { ProjectConfig } from '../config.js';
import type { CoordExec } from '../coordinator/coord-exec.js';
import { repoDirFor } from '../coordinator/paths.js';

/**
 * The README.md and AGENTS.md of a managed project's local clone, for triage context. The clone is
 * coord-owned, so it is read as coord (never as root, which a planted symlink could point at Bullpen's own
 * files), at most DOC_READ_BYTES each. A missing or unreadable file is simply left out. Nothing is run.
 */

export const REPO_DOC_NAMES: readonly string[] = ['README.md', 'AGENTS.md'];
export const DOC_READ_BYTES = 8 * 1024;
const ROOT_DIR = '/';

export interface RepoDoc {
  name: string;
  text: string;
}

/** Repo docs for a Workbench project id; empty for a project Bullpen does not manage. */
export type RepoDocsReader = (workbenchProject: string) => Promise<RepoDoc[]>;

export interface RepoDocsDeps {
  exec: CoordExec;
  dataDir: string;
  projects: readonly ProjectConfig[];
}

/** The argv that reads at most DOC_READ_BYTES of `path` as coord. */
export function readDocCommand(path: string): string[] {
  return ['head', '-c', String(DOC_READ_BYTES), '--', path];
}

async function readDoc(exec: CoordExec, dir: string, name: string): Promise<RepoDoc | undefined> {
  const result = await exec(readDocCommand(join(dir, name)), ROOT_DIR);
  if (result.code !== 0 || result.stdout.trim() === '') return undefined;
  return { name, text: result.stdout };
}

export function createRepoDocsReader(deps: RepoDocsDeps): RepoDocsReader {
  return async (workbenchProject) => {
    const project = deps.projects.find((candidate) => candidate.workbenchProject === workbenchProject);
    if (project === undefined) return [];
    const dir = repoDirFor(deps.dataDir, project.name);
    const docs = await Promise.all(REPO_DOC_NAMES.map((name) => readDoc(deps.exec, dir, name)));
    return docs.filter((doc): doc is RepoDoc => doc !== undefined);
  };
}

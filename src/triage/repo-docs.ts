import { join } from 'node:path';
import type { ProjectConfig } from '../config.js';
import type { CoordExec } from '../coordinator/coord-exec.js';
import { repoDirFor } from '../coordinator/paths.js';

/**
 * The README.md and AGENTS.md of a managed project's local clone, for triage context. The clone is
 * coord-owned, so it is read as coord (never as root), at most DOC_READ_BYTES each, and only when the doc
 * is a regular file that is not a symlink and resolves inside the clone. Anything else (missing, a
 * symlink, a FIFO, outside the repo, unreadable, or slower than DOC_READ_TIMEOUT_SECONDS) is simply left
 * out. A clone a coordinator is working in right now is not read at all. Nothing from the repo is run.
 */

export const REPO_DOC_NAMES: readonly string[] = ['README.md', 'AGENTS.md'];
export const DOC_READ_BYTES = 8 * 1024;
const ROOT_DIR = '/';
export const DOC_READ_TIMEOUT_SECONDS = 5;
/**
 * Run as coord with `sh -c SCRIPT sh <doc path> <repo dir>`: refuses a symlink, a non-regular file or a path
 * that resolves outside the repo dir (non-zero exit), else prints at most DOC_READ_BYTES of the file.
 */
export const READ_DOC_SCRIPT = [
  'test -L "$1" && exit 3',
  'test -f "$1" || exit 4',
  'real=$(readlink -f -- "$1") || exit 5',
  'root=$(readlink -f -- "$2") || exit 5',
  'case "$real" in "$root"/*) ;; *) exit 6 ;; esac',
  `exec head -c ${DOC_READ_BYTES} -- "$real"`,
].join('\n');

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
  /** True while a coordinator run is active for this Bullpen project name (its clone may be mid-change). */
  isRepoBusy: (projectName: string) => boolean;
}

/** The argv that reads at most DOC_READ_BYTES of `path` as coord, only if it is a plain file inside `dir`, within the timeout. */
export function readDocCommand(path: string, dir: string): string[] {
  return ['timeout', String(DOC_READ_TIMEOUT_SECONDS), 'sh', '-c', READ_DOC_SCRIPT, 'sh', path, dir];
}

async function readDoc(exec: CoordExec, dir: string, name: string): Promise<RepoDoc | undefined> {
  const result = await exec(readDocCommand(join(dir, name), dir), ROOT_DIR);
  if (result.code !== 0 || result.stdout.trim() === '') return undefined;
  return { name, text: result.stdout };
}

export function createRepoDocsReader(deps: RepoDocsDeps): RepoDocsReader {
  return async (workbenchProject) => {
    const project = deps.projects.find((candidate) => candidate.workbenchProject === workbenchProject);
    if (project === undefined || deps.isRepoBusy(project.name)) return [];
    const dir = repoDirFor(deps.dataDir, project.name);
    const docs = await Promise.all(REPO_DOC_NAMES.map((name) => readDoc(deps.exec, dir, name)));
    return docs.filter((doc): doc is RepoDoc => doc !== undefined);
  };
}

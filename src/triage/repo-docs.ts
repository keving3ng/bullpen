import { join } from 'node:path';
import type { ProjectConfig } from '../config.js';
import type { CoordExec } from '../coordinator/coord-exec.js';
import { repoDirFor } from '../coordinator/paths.js';

export const REPO_DOC_NAMES: readonly string[] = ['README.md', 'AGENTS.md'];
export const DOC_READ_BYTES = 8 * 1024;
const ROOT_DIR = '/';
export const DOC_READ_TIMEOUT_SECONDS = 5;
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

export type RepoDocsReader = (workbenchProject: string) => Promise<RepoDoc[]>;

export interface RepoDocsDeps {
  exec: CoordExec;
  dataDir: string;
  projects: readonly ProjectConfig[];
  isRepoBusy: (projectName: string) => boolean;
}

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

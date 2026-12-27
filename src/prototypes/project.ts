import { createHash } from 'node:crypto';
import type { PrototypeRecord } from '../clients/keg-prototypes.js';
import type { ProjectConfig } from '../config.js';
import { isProtectedProject } from '../dispatch-authority.js';
import { briefHash } from './brief.js';

export const PROTOTYPE_PREFIX = 'proto-';
export const REPO_ORG = 'keg-protos';
const WORKBENCH_NAME_CHARS = 11;
const WORKBENCH_HASH_CHARS = 4;
const KEG_DEPLOY_COMMAND = ['../jonas-config/scripts/manta', 'deploy'];

export function workbenchProjectFor(name: string): string {
  const hash = createHash('sha256').update(name).digest('hex').slice(0, WORKBENCH_HASH_CHARS);
  return `p${name.replaceAll('-', '').slice(0, WORKBENCH_NAME_CHARS)}${hash}`;
}

export type PrototypeProject = { ok: true; project: ProjectConfig } | { ok: false; reason: string };

export function prototypeProject(record: PrototypeRecord, own: readonly ProjectConfig[]): PrototypeProject {
  const name = `${PROTOTYPE_PREFIX}${record.name}`;
  const repo = `https://github.com/${REPO_ORG}/${record.name}.git`;
  const workbenchProject = workbenchProjectFor(record.name);
  if (record.repo_url !== repo) return { ok: false, reason: `its repo is not ${repo}` };
  if (briefHash(record.brief) !== record.brief_hash) return { ok: false, reason: 'its brief does not match its brief hash' };
  if (own.some((project) => project.name === name || project.workbenchProject === workbenchProject)) {
    return { ok: false, reason: 'its name or Workbench project is already taken' };
  }
  const project: ProjectConfig = {
    name,
    kind: 'code',
    workbenchProject,
    repo,
    testCommand: ['npm', 'test'],
    deploy: { kind: 'keg', kegService: name, deployCommand: [...KEG_DEPLOY_COMMAND] },
    prototype: record.name,
  };
  return isProtectedProject(project) ? { ok: false, reason: 'it would be a protected project' } : { ok: true, project };
}

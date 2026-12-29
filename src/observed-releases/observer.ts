import type { DatabaseSync } from 'node:sqlite';
import type { CommitComparison } from '../clients/github-commits.js';
import type { ObservedReleaseRecorder } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { errorMessage } from '../errors.js';
import { newestKegRelease } from './keg-release.js';
import type { KegRelease } from './keg-release.js';
import { saveSeenRelease, seenRelease } from './store.js';

const SETTLE_MS = 10 * 60 * 1000;

export type ReleaseJobClaim = 'none' | 'working' | 'recorded';

export interface ReleaseObserverDeps {
  db: DatabaseSync;
  projects: readonly ProjectConfig[];
  now: () => number;
  readReleases: (service: string) => Promise<unknown>;
  compare: (project: ProjectConfig, base: string, head: string) => Promise<CommitComparison>;
  releaseJobClaim: (project: ProjectConfig, commit: string) => ReleaseJobClaim;
  record: ObservedReleaseRecorder;
  warn: (project: string, message: string) => void;
}

type Warn = (message: string) => void;

interface Observation {
  project: ProjectConfig;
  service: string;
  warn: Warn;
}

async function coveredCommits(deps: ReleaseObserverDeps, { project, warn }: Observation, base: string | undefined, head: string): Promise<string[] | undefined> {
  if (base === undefined) return [head];
  const { status, commits, complete } = await deps.compare(project, base, head);
  if (status === 'behind') {
    warn(`Keg now runs ${head}, which is older than ${base}: nothing was recorded, so Workbench may still show newer commits as live`);
    return undefined;
  }
  if (status === 'diverged') warn(`Keg now runs ${head}, which does not contain ${base}: Workbench may still show commits that were taken out as live`);
  if (!complete) warn(`GitHub did not list every commit between ${base} and ${head}: some are missing from the live record`);
  return [...new Set([head, ...commits])];
}

async function recordRelease(deps: ReleaseObserverDeps, observation: Observation, release: KegRelease & { commit: string }): Promise<void> {
  const { project } = observation;
  const claim = deps.releaseJobClaim(project, release.commit);
  if (claim === 'working') return;
  const base = seenRelease(deps.db, project.name)?.commit;
  if (claim === 'none' && base !== release.commit) {
    const covers = await coveredCommits(deps, observation, base, release.commit);
    if (covers !== undefined) await deps.record({ projectId: project.workbenchProject, commitSha: release.commit, releaseId: release.id, covers });
  }
  saveSeenRelease(deps.db, project.name, { releaseId: release.id, commit: release.commit });
}

async function observeService(deps: ReleaseObserverDeps, observation: Observation): Promise<void> {
  const release = newestKegRelease(await deps.readReleases(observation.service));
  if (release === undefined) return;
  if (release.id === seenRelease(deps.db, observation.project.name)?.releaseId) return;
  if (deps.now() - release.createdSeconds * 1000 < SETTLE_MS) return;
  const { commit } = release;
  if (commit === undefined) {
    observation.warn(`Keg release ${release.id} of ${observation.service} records no commit, so it cannot be recorded as live`);
    return;
  }
  await recordRelease(deps, observation, { ...release, commit });
}

export function createReleaseObserver(deps: ReleaseObserverDeps): () => Promise<void> {
  const warned = new Map<string, Set<string>>();
  const observe = async (project: ProjectConfig, service: string): Promise<void> => {
    const before = warned.get(project.name) ?? new Set<string>();
    const current = new Set<string>();
    const warn: Warn = (message) => {
      current.add(message);
      if (!before.has(message)) deps.warn(project.name, message);
    };
    try {
      await observeService(deps, { project, service, warn });
    } catch (error) {
      warn(`could not record the live release of ${service}: ${errorMessage(error)}`);
    }
    warned.set(project.name, current);
  };
  return async () => {
    for (const project of deps.projects) {
      if (project.deploy.kind === 'keg') await observe(project, project.deploy.kegService);
    }
  };
}

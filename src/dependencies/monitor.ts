import type { DatabaseSync } from 'node:sqlite';
import { reportSafely, sleepUnlessAborted, withTimeout } from '../async.js';
import type { DiskUsage, MemoryUsage } from '../healing/conditions.js';
import type { SecretStoreHealth } from '../secret-store-health.js';
import { pruneSamples, recordSample } from './samples.js';
import type { Dependency, Observation } from './samples.js';

export const SAMPLE_INTERVAL_MS = 2 * 60_000;
export const HOST_FULL_PERCENT = 90;
const PROBE_LIMIT_MS = 30_000;
const PERCENT = 100;
const GITHUB_URL = 'https://github.com/';
const CLAUDE_URL = 'https://api.anthropic.com/';

export type DependencyProbes = Record<Dependency, () => Promise<Observation | undefined>>;

export interface ProbeSources {
  workbenchUrl: string;
  kegUrl: string;
  reachable: (url: string) => Promise<boolean>;
  secretStore: () => Promise<SecretStoreHealth>;
  memoryUsage: () => Promise<MemoryUsage | undefined>;
  diskUsage: () => Promise<DiskUsage | undefined>;
  now: () => number;
}

function hostObservation(used: number, total: number): Observation | undefined {
  return total > 0 ? { ok: (used / total) * PERCENT < HOST_FULL_PERCENT } : undefined;
}

export function dependencyProbes(sources: ProbeSources): DependencyProbes {
  const timed = (check: () => Promise<boolean>) => async (): Promise<Observation> => {
    const startedAt = sources.now();
    const ok = await check();
    return { ok, latencyMs: Math.max(0, sources.now() - startedAt) };
  };
  return {
    Workbench: timed(() => sources.reachable(sources.workbenchUrl)),
    vault: timed(async () => (await sources.secretStore()).reachable),
    Keg: timed(() => sources.reachable(sources.kegUrl)),
    GitHub: timed(() => sources.reachable(GITHUB_URL)),
    Claude: timed(() => sources.reachable(CLAUDE_URL)),
    'host memory': async () => {
      const usage = await sources.memoryUsage();
      return usage === undefined ? undefined : hostObservation(usage.usedBytes, usage.limitBytes);
    },
    'host disk': async () => {
      const usage = await sources.diskUsage();
      return usage === undefined ? undefined : hostObservation(usage.usedBytes, usage.totalBytes);
    },
  };
}

export interface MonitorDeps {
  db: DatabaseSync;
  probes: DependencyProbes;
  now: () => number;
  onError: (error: unknown) => void;
  probeLimitMs?: number;
}

export async function sampleDependencies(deps: MonitorDeps, signal: AbortSignal): Promise<void> {
  const at = deps.now();
  const observed = await Promise.all((Object.keys(deps.probes) as Dependency[]).map(async (dependency) => {
    try {
      return { dependency, observation: await withTimeout(deps.probes[dependency](), deps.probeLimitMs ?? PROBE_LIMIT_MS, `${dependency} check`) };
    } catch (error) {
      reportSafely(deps.onError, error);
      return { dependency, observation: undefined };
    }
  }));
  if (signal.aborted) return;
  for (const { dependency, observation } of observed) {
    if (observation !== undefined) recordSample(deps.db, dependency, at, observation);
  }
  pruneSamples(deps.db, at);
}

export async function runDependencyMonitor(deps: MonitorDeps, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    await sleepUnlessAborted(SAMPLE_INTERVAL_MS, signal);
    if (signal.aborted) return;
    try {
      await sampleDependencies(deps, signal);
    } catch (error) {
      reportSafely(deps.onError, error);
    }
  }
}

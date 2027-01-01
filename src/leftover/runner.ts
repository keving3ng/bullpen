import { chmod, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient } from '../clients/workbench.js';
import { githubTokenSecretOf, type CoordUser, type ProjectConfig } from '../config.js';
import { buildHardenedGitAuthEnv } from '../coordinator/env.js';
import { getDirective } from '../directives.js';
import { errorMessage } from '../errors.js';
import type { GuardRoot } from '../coordinator/resource-guard.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import type { JobRunner, JobSkip } from '../scheduler/scheduler.js';
import type { GithubTokenSecretName } from '../config.js';
import { saveReading } from '../usage/chatgpt-meter.js';
import { isSwitchedOff, sqliteAttempts } from './store.js';
import { proveIsolation } from './isolation-proof.js';
import { readMeter } from './meter.js';
import { handOverSaved, nextClaim, type QueueDeps } from './queue.js';
import { tick, type TickDeps } from './tick.js';
import { asCodex, resetCodexHome, restoreCodexConfig, runAs, stopCodexProcesses, type Box } from './users.js';
import { work } from './work.js';

const ACTOR = 'bullpen-chatgpt';
const DIRECTIVE_ZERO = 0;
const SHARED_PROJECTS = ['bullpen'];
const PRIVATE_MODE = 0o700;

export interface ChatgptRunnerDeps {
  db: DatabaseSync;
  redactor: Redactor;
  dataDir: string;
  now(): Date;
  users: { codex: CoordUser; git: CoordUser };
  projects: readonly ProjectConfig[];
  secret(name: GithubTokenSecretName): Promise<string>;
  workbench: WorkbenchClient;
  forbidden: readonly string[];
  halted(): string | undefined;
  shutdown: AbortSignal;
  guardRoots: Map<number, GuardRoot>;
}

function boxFor(deps: ChatgptRunnerDeps): Box {
  return {
    codex: 'codex',
    home: join(deps.dataDir, 'codex'),
    folder: join(deps.dataDir, 'codex-work'),
    codexUser: deps.users.codex,
    gitUser: deps.users.git,
  };
}

function privatePaths(deps: ChatgptRunnerDeps): string[] {
  const names = ['bullpen.db', 'bullpen.db-wal', 'claude-leon', 'memory/leon', 'repos', 'codex-work/git'];
  return ['/proc/1/environ', ...names.map((name) => join(deps.dataDir, name)), ...deps.forbidden];
}

async function prepareHome(box: Box): Promise<void> {
  await mkdir(box.home, { recursive: true });
  await chmod(box.home, PRIVATE_MODE);
  await runAs({ uid: 0, gid: 0 }, ['chown', '-h', `${box.codexUser.uid}:${box.codexUser.gid}`, box.home], '/', { PATH: process.env['PATH'] ?? '' });
}

async function signedIn(box: Box): Promise<boolean> {
  try {
    return (await lstat(join(box.home, 'auth.json'))).isFile();
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function queueFor(deps: ChatgptRunnerDeps, box: Box): QueueDeps {
  const shared = deps.projects.filter((project) => SHARED_PROJECTS.includes(project.name));
  const remoteOf = async (projectId: string): Promise<{ url: string; token: string }> => {
    const project = shared.find((candidate) => candidate.workbenchProject === projectId);
    if (project === undefined) throw new Error(`no shared repository for ${projectId}`);
    return { url: project.repo, token: await deps.secret(githubTokenSecretOf(project)) };
  };
  return {
    db: deps.db,
    workbench: deps.workbench,
    projects: shared.map((project) => project.workbenchProject),
    now: deps.now,
    attempts: sqliteAttempts(deps.db),
    branchExists: async (projectId, branch) => {
      const { url, token } = await remoteOf(projectId);
      const env = { ...buildHardenedGitAuthEnv(token, '*'), PATH: process.env['PATH'] ?? '', HOME: '/nonexistent', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
      return (await runAs(box.gitUser, ['git', 'ls-remote', '--heads', url, branch], '/', env)).trim() !== '';
    },
  };
}

function guard(deps: ChatgptRunnerDeps, pid: number, ticket: string): () => void {
  deps.guardRoots.set(pid, { pid, runId: `chatgpt-${ticket}`, project: SHARED_PROJECTS[0] ?? '', ticket, agent: ACTOR, directive: 0 });
  return () => void deps.guardRoots.delete(pid);
}

export function recordingMeter(deps: Pick<ChatgptRunnerDeps, 'db' | 'now'>, read: TickDeps['meter']): TickDeps['meter'] {
  return async () => {
    const reading = await read();
    saveReading(deps.db, reading, deps.now());
    return reading;
  };
}

export function quietLog(write: TickDeps['log']): TickDeps['log'] {
  let lastIdle: unknown;
  return (event) => {
    const idle = event['event'] === 'idle' ? event['reason'] : undefined;
    if (idle === undefined || idle !== lastIdle) write(event);
    lastIdle = idle;
  };
}

export function createChatgptRunner(deps: ChatgptRunnerDeps): JobRunner {
  const box = boxFor(deps);
  const log = quietLog((event) => {
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'chatgpt', payload: event });
  });
  const idle = (reason: string): JobSkip => {
    log({ event: 'idle', reason });
    return { skipped: reason };
  };
  const halted = (): string | undefined => {
    if (isSwitchedOff(deps.db)) return 'switched off';
    if (getDirective(deps.db, DIRECTIVE_ZERO)?.active !== true) return 'autonomy is paused';
    return deps.halted();
  };
  return async () => {
    const stopped = halted();
    if (stopped !== undefined) return idle(stopped);
    await prepareHome(box);
    try {
      if (await signedIn(box)) await stopCodexProcesses(box);
      await proveIsolation(box, privatePaths(deps));
    } catch (error) {
      log({ event: 'failed', why: errorMessage(error) });
      return { skipped: 'isolation_check_failed' };
    }
    if (!(await signedIn(box))) return idle('isolation proven; waiting for the ChatGPT sign-in');
    await resetCodexHome(box);
    const queue = queueFor(deps, box);
    const remoteFor = async (projectId: string): Promise<{ url: string; token: string }> => {
      const project = deps.projects.find((candidate) => candidate.workbenchProject === projectId);
      if (project === undefined) throw new Error(`no repository for ${projectId}`);
      return { url: project.repo, token: await deps.secret(githubTokenSecretOf(project)) };
    };
    const unreadable = await tick({
      now: deps.now,
      halted,
      meter: recordingMeter(deps, async () => {
        await restoreCodexConfig(box);
        return readMeter(box.codex, asCodex(box));
      }),
      handOverSaved: () => handOverSaved(queue, log),
      nextClaim: (done, early) => nextClaim(queue, done, early),
      work: (job, stop) => work({ box, remoteFor, shutdown: deps.shutdown, started: (pid, running) => guard(deps, pid, running.ticketId) }, job, stop),
      log,
    });
    return unreadable === undefined ? 'ok' : { skipped: unreadable };
  };
}

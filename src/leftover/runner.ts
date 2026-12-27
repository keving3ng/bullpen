import { chmod, lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient } from '../clients/workbench.js';
import { githubTokenSecretOf, type CoordUser, type ProjectConfig } from '../config.js';
import { buildHardenedGitAuthEnv } from '../coordinator/env.js';
import { errorMessage } from '../errors.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import type { GithubTokenSecretName } from '../config.js';
import { isSwitchedOff, sqliteAttempts } from './store.js';
import { proveIsolation } from './isolation-proof.js';
import { readMeter } from './meter.js';
import { nextClaim, type QueueDeps } from './queue.js';
import { tick } from './tick.js';
import { asCodex, resetCodexHome, runAs, stopCodexProcesses, type Box } from './users.js';
import { work } from './work.js';

const ACTOR = 'bullpen-chatgpt';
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
    workbench: deps.workbench,
    projects: shared.map((project) => project.workbenchProject),
    now: deps.now,
    attempts: sqliteAttempts(deps.db),
    branchExists: async (projectId, branch) => {
      const { url, token } = await remoteOf(projectId);
      const env = { ...buildHardenedGitAuthEnv(token, box.folder), PATH: process.env['PATH'] ?? '', HOME: box.home };
      return (await runAs(box.gitUser, ['git', 'ls-remote', '--heads', url, branch], '/', env)).trim() !== '';
    },
  };
}

export function createChatgptRunner(deps: ChatgptRunnerDeps): () => Promise<'ok' | 'skipped'> {
  const box = boxFor(deps);
  let lastIdle = '';
  const log = (event: Record<string, unknown>): void => {
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'chatgpt', payload: event });
  };
  const idle = (reason: string): 'skipped' => {
    if (reason !== lastIdle) log({ event: 'idle', reason });
    lastIdle = reason;
    return 'skipped';
  };
  const halted = (): string | undefined => (isSwitchedOff(deps.db) ? 'switched off' : deps.halted());
  return async () => {
    const stopped = halted();
    if (stopped !== undefined) return idle(stopped);
    await prepareHome(box);
    try {
      await stopCodexProcesses(box);
      await proveIsolation(box, privatePaths(deps));
    } catch (error) {
      log({ event: 'failed', why: errorMessage(error) });
      return 'skipped';
    }
    if (!(await signedIn(box))) return idle('isolation proven; waiting for the ChatGPT sign-in');
    const queue = queueFor(deps, box);
    const remoteFor = async (projectId: string): Promise<{ url: string; token: string }> => {
      const project = deps.projects.find((candidate) => candidate.workbenchProject === projectId);
      if (project === undefined) throw new Error(`no repository for ${projectId}`);
      return { url: project.repo, token: await deps.secret(githubTokenSecretOf(project)) };
    };
    await tick({
      now: deps.now,
      halted,
      meter: async () => {
        await resetCodexHome(box);
        return readMeter(box.codex, asCodex(box));
      },
      nextClaim: (done) => nextClaim(queue, done),
      work: (job, stop) => work({ box, remoteFor }, job, stop),
      log,
    });
    return 'ok';
  };
}

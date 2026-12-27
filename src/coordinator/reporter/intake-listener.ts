import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { listUnexitedStartedRunIds } from '../../store/agent-runs.js';
import type { Redactor } from '../../store/redact.js';
import { createAgentIntake } from './intake.js';
import type { AgentIntake } from './intake.js';
import type { RemoteRuntime } from './remote-attempt.js';

const LAUNCHER_ID = 'jonas';
export const DEFAULT_AGENT_PORT = 8443;
const POLL_MS = 1_000;
const QUEUE_WAIT_MS = 300_000;

export interface ContainerHostDeps {
  db: DatabaseSync;
  redactor: Redactor;
  port: number | undefined;
  wanted: boolean;
  readLauncherToken: () => Promise<string | undefined>;
}

export interface ContainerHost {
  runtime: RemoteRuntime;
  start(): Promise<void>;
  stop(): Promise<void>;
  address(): ReturnType<Server['address']>;
}

export function createContainerHost(deps: ContainerHostDeps): ContainerHost {
  let intake: AgentIntake | undefined;
  let server: Server | undefined;
  const running = (): AgentIntake => {
    if (intake === undefined) throw new Error('the agent intake is not running: no agent-launcher-token is saved');
    return intake;
  };
  return {
    runtime: {
      intake: {
        queueRun: (runId, imageDigest, job) => running().queueRun(runId, imageDigest, job),
        stopRun: (runId) => running().stopRun(runId),
        readRun: (runId, afterSeq) => running().readRun(runId, afterSeq),
      },
      now: () => Date.now(),
      pollMs: POLL_MS,
      queueWaitMs: QUEUE_WAIT_MS,
    },
    start: async () => {
      if (!deps.wanted && deps.port === undefined) return;
      const token = await deps.readLauncherToken();
      if (token === undefined) return;
      const created = createAgentIntake({ db: deps.db, redactor: deps.redactor, launcherTokens: new Map([[LAUNCHER_ID, token]]), now: () => new Date() });
      for (const runId of listUnexitedStartedRunIds(deps.db, LAUNCHER_ID)) created.stopRun(runId);
      intake = created;
      const listener = createServer((request, response) => created.handle(request, response));
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(deps.port ?? DEFAULT_AGENT_PORT, resolve);
      });
      server = listener;
    },
    stop: async () => {
      const listener = server;
      if (listener === undefined) return;
      server = undefined;
      listener.closeAllConnections();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    },
    address: () => server?.address() ?? null,
  };
}

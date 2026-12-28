import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import { deleteAgentRecordsBefore, listUnconfirmedAgentRunIds, recordAgentRunLost, requestAgentRunStop } from '../../store/agent-runs.js';
import type { Redactor } from '../../store/redact.js';
import { createAgentIntake } from './intake.js';
import type { AgentIntake } from './intake.js';
import { BECKWITH, JONAS } from './launchers.js';
import type { RemoteRuntime } from './remote-attempt.js';
import { AUTO_BIND, autoBindHost, isAllowedSource, isWildcardHost, sourceAllowlist } from './source-allowlist.js';
import type { Interfaces } from './source-allowlist.js';

const ENDED_BY_OPERATOR = 'the operator said its container has ended';
export const DEFAULT_AGENT_PORT = 8443;
const POLL_MS = 1_000;
const QUEUE_WAIT_MS = 300_000;
export const STOP_CONFIRM_MS = 300_000;
const RECORDS_KEPT_MS = 14 * 24 * 60 * 60_000;

export interface ContainerHostDeps {
  db: DatabaseSync;
  redactor: Redactor;
  port: number | undefined;
  wanted: boolean;
  bind: string | undefined;
  sources: readonly string[] | undefined;
  readLauncherToken: () => Promise<string | undefined>;
  readBeckwithToken?: (() => Promise<string | undefined>) | undefined;
  endedRuns?: readonly string[] | undefined;
  releasedCommit?: (() => Promise<string | undefined>) | undefined;
  interfaces?: Interfaces | undefined;
}

export interface ContainerHost {
  runtime: RemoteRuntime;
  start(): Promise<void>;
  stop(): Promise<void>;
  address(): ReturnType<Server['address']>;
}

async function listen(intake: AgentIntake, bind: string, port: number, sources: readonly string[]): Promise<Server> {
  const allowed = sourceAllowlist(sources);
  const listener = createServer((request, response) => intake.handle(request, response));
  listener.prependListener('connection', (socket: Socket) => {
    if (!isAllowedSource(allowed, socket.remoteAddress)) socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(port, bind, resolve);
  });
  const bound = listener.address();
  if (bound !== null && typeof bound !== 'string' && isWildcardHost(bound.address)) {
    listener.close();
    throw new Error(`the agent bind host ${bind} listens on every address`);
  }
  return listener;
}

async function launcherTokens(deps: ContainerHostDeps): Promise<Map<string, string>> {
  const tokens = new Map<string, string>();
  const jonas = await deps.readLauncherToken();
  if (jonas !== undefined) tokens.set(JONAS, jonas);
  const beckwith = await deps.readBeckwithToken?.();
  if (beckwith !== undefined && beckwith !== jonas) tokens.set(BECKWITH, beckwith);
  return tokens;
}

export function createContainerHost(deps: ContainerHostDeps): ContainerHost {
  let intake: AgentIntake | undefined;
  let server: Server | undefined;
  let servesJonas = false;
  const running = (): AgentIntake => {
    if (intake === undefined) throw new Error('the agent intake is not running: no agent-launcher-token is saved');
    return intake;
  };
  return {
    runtime: {
      intake: {
        queueRun: (runId, imageDigest, job, target, takesCommits) => {
          if (target === undefined && !servesJonas) throw new Error('the agent intake is not running: no agent-launcher-token is saved');
          running().queueRun(runId, imageDigest, job, target, takesCommits);
        },
        readyPollAt: (launcherId) => intake?.readyPollAt(launcherId),
        stopRun: (runId) => running().stopRun(runId),
        readRun: (runId, afterSeq) => running().readRun(runId, afterSeq),
      },
      now: () => Date.now(),
      pollMs: POLL_MS,
      queueWaitMs: QUEUE_WAIT_MS,
      stopConfirmMs: STOP_CONFIRM_MS,
    },
    start: async () => {
      deleteAgentRecordsBefore(deps.db, new Date(Date.now() - RECORDS_KEPT_MS));
      for (const runId of deps.endedRuns ?? []) recordAgentRunLost(deps.db, runId, ENDED_BY_OPERATOR);
      const unconfirmed = listUnconfirmedAgentRunIds(deps.db);
      for (const runId of unconfirmed) requestAgentRunStop(deps.db, runId);
      const needed = deps.wanted || deps.port !== undefined;
      if (!needed && unconfirmed.length === 0) return;
      const { bind, sources } = deps;
      if (bind === undefined || sources === undefined) {
        if (needed) throw new Error('the agent listener needs a bind host and a source allowlist');
        return;
      }
      const tokens = await launcherTokens(deps);
      if (tokens.size === 0) return;
      servesJonas = tokens.has(JONAS);
      const created = createAgentIntake({ db: deps.db, redactor: deps.redactor, launcherTokens: tokens, now: () => new Date(), releasedCommit: deps.releasedCommit });
      intake = created;
      const host = bind === AUTO_BIND ? autoBindHost(sources, deps.interfaces ?? networkInterfaces) : bind;
      server = await listen(created, host, deps.port ?? DEFAULT_AGENT_PORT, sources);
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

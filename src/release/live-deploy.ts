import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { abortAfter } from '../async.js';
import { errorMessage } from '../errors.js';
import type { CoordUser } from '../config.js';
import type { CoordCommand } from './run-as.js';

const CHILD_PATH = fileURLToPath(new URL('./live-deploy-child.js', import.meta.url));
const CHILD_ARGS = ['--disable-warning=ExperimentalWarning'];
const CHILD_ENV_KEYS: readonly string[] = ['PATH', 'BULLPEN_RUNTIME_SETTINGS'];
const STOP_GRACE_MS = 10_000;

export interface LooseningNotice {
  commitSha: string;
  text: string;
}

export interface LiveDeployJob {
  liveDir: string;
  gitEnv: Record<string, string>;
  selfDeployEnv: Record<string, string>;
  recordFile: string;
  kegToken: string;
  attempt: string;
  reviewerCredential: { key: string; value: string };
  tests: CoordCommand;
  user: CoordUser | undefined;
  pollIntervalMs?: number;
}

export interface LiveDeployResult {
  code: number;
  output: string;
}

export type ParentMessage = { kind: 'job'; job: LiveDeployJob } | { kind: 'abort' };

export type ReviewMessage = { kind: 'announce'; notice: LooseningNotice } | ({ kind: 'done' } & LiveDeployResult);

export interface LiveDeployInput extends LiveDeployJob {
  announceLoosening: (notice: LooseningNotice) => Promise<void>;
  signal: AbortSignal;
}

function childEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(CHILD_ENV_KEYS.map((key) => [key, process.env[key]]));
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

function stopOnAbort(child: ChildProcess, signal: AbortSignal): void {
  const stop = (): void => {
    child.send({ kind: 'abort' } satisfies ParentMessage, () => undefined);
    const grace = abortAfter(STOP_GRACE_MS);
    grace.abort.signal.addEventListener('abort', () => killGroup(child));
    child.on('exit', grace.cancel);
  };
  if (signal.aborted) return stop();
  signal.addEventListener('abort', stop, { once: true });
  child.on('exit', () => signal.removeEventListener('abort', stop));
}

export function runLiveDeploy({ announceLoosening, signal, ...job }: LiveDeployInput): Promise<LiveDeployResult> {
  return new Promise((resolve) => {
    const child = fork(CHILD_PATH, [], { env: childEnv(), execArgv: CHILD_ARGS, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], detached: true });
    const notices: Promise<void>[] = [];
    let result: LiveDeployResult | undefined;
    let failure = '';
    child.on('message', (message: ReviewMessage) => {
      if (message.kind === 'announce') notices.push(announceLoosening(message.notice));
      else result = { code: message.code, output: message.output };
    });
    child.on('error', (error) => {
      failure = errorMessage(error);
    });
    child.on('close', (code) => {
      const ended = { code: 1, output: `self-deploy failed: the review process ended without a result (${signal.aborted ? 'stopped' : `exit ${String(code)}`}) ${failure}`.trim() };
      void Promise.allSettled(notices).then(() => resolve(result ?? ended));
    });
    child.send({ kind: 'job', job } satisfies ParentMessage);
    stopOnAbort(child, signal);
  });
}

import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { abortAfter } from '../async.js';
import { errorMessage } from '../errors.js';
import type { CoordUser } from '../config.js';
import { roleModel } from '../model-roles.js';
import type { ModelSetting } from '../models.js';
import type { ReviewerReport } from '../selfdeploy/reviewer-billing.js';
import type { Attest, ReviewedCommit, Signing } from '../selfdeploy/reviewer-attestation.js';
import { runTimed } from './timed-command.js';
import type { CoordCommand } from './run-as.js';
import { sweepTestUser } from './test-user-sweep.js';
import { killsBetween, readMemoryKills } from './test-failure.js';
import type { TestRun } from './test-failure.js';
import { UNTRACED } from '../trace/spans.js';
import type { StepTimer } from '../trace/spans.js';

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
  reviewerCredential: { key: string; value: string; budgetUsd?: number | undefined };
  reviewerModel?: ModelSetting;
  pollIntervalMs?: number;
}

export interface LiveDeployResult {
  code: number;
  output: string;
  reviewer?: ReviewerReport | undefined;
}

export interface CandidateTests {
  passed: boolean;
  output: string;
}

export type SwapAnswer = { go: true; kegToken: string } | { go: false; reason: string };

export type ParentMessage = { kind: 'job'; job: LiveDeployJob } | { kind: 'abort' } | ({ kind: 'tested' } & CandidateTests) | { kind: 'swap'; answer: SwapAnswer } | { kind: 'attested'; signing: Signing | undefined };

export type ReviewMessage = { kind: 'test' } | { kind: 'passed' } | { kind: 'announce'; notice: LooseningNotice } | { kind: 'reviewed'; reviewer: ReviewerReport } | { kind: 'answered'; startMs: number; endMs: number } | { kind: 'attest'; reviewed: ReviewedCommit } | ({ kind: 'done' } & LiveDeployResult);

export interface LiveDeployInput extends LiveDeployJob {
  tests: CoordCommand;
  user: CoordUser | undefined;
  sweepUser?: boolean | undefined;
  awaitSwap?: ((gone: AbortSignal) => Promise<SwapAnswer>) | undefined;
  timeoutMs: number;
  releaseCommit: string;
  attest?: Attest | undefined;
  announceLoosening: (notice: LooseningNotice) => Promise<void>;
  onReviewed?: ((report: ReviewerReport) => void) | undefined;
  onTestsFailed?: ((run: TestRun) => void) | undefined;
  steps?: StepTimer | undefined;
  signal: AbortSignal;
}

function childEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(CHILD_ENV_KEYS.map((key) => [key, process.env[key]]));
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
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

type CandidateRunner = Pick<LiveDeployInput, 'user' | 'sweepUser' | 'onTestsFailed'> & { steps: StepTimer };

function reportFailedTests(onTestsFailed: CandidateRunner['onTestsFailed'], run: TestRun): void {
  try {
    onTestsFailed?.(run);
  } catch (error) {
    console.error(`release test failure not recorded: ${errorMessage(error)}`);
  }
}

async function testCandidate(child: ChildProcess, command: CoordCommand, { user, sweepUser, onTestsFailed, steps }: CandidateRunner, signal: AbortSignal): Promise<void> {
  const killsBefore = await readMemoryKills();
  const tests = await runTimed(steps, 'tests', command, user, signal);
  if (tests.code !== 0) {
    reportFailedTests(onTestsFailed, { ...tests, memoryKills: killsBetween(killsBefore, await readMemoryKills()), stopped: signal.aborted });
  }
  if (sweepUser === true && user !== undefined) await sweepTestUser(user);
  if (!child.connected) return;
  child.send({ kind: 'tested', passed: tests.code === 0, output: tests.output } satisfies ParentMessage, () => undefined);
}

export function workTimer(timeoutMs: number): { signal: AbortSignal; pause: () => void; resume: () => void } {
  const expired = new AbortController();
  let remainingMs = timeoutMs;
  let pause = (): void => undefined;
  const resume = (): void => {
    const startedAt = Date.now();
    const timer = abortAfter(remainingMs);
    timer.abort.signal.addEventListener('abort', () => expired.abort());
    pause = () => {
      timer.cancel();
      remainingMs = Math.max(0, remainingMs - (Date.now() - startedAt));
      pause = () => undefined;
    };
  };
  resume();
  return { signal: expired.signal, pause: () => pause(), resume };
}

async function answerSwap(child: ChildProcess, awaitSwap: () => Promise<SwapAnswer>, work: ReturnType<typeof workTimer>): Promise<void> {
  work.pause();
  let answer: SwapAnswer;
  try {
    answer = await awaitSwap();
  } catch (error) {
    answer = { go: false, reason: `the wait to submit failed: ${errorMessage(error)}` };
  }
  work.resume();
  if (child.connected) child.send({ kind: 'swap', answer } satisfies ParentMessage, () => undefined);
}

async function answerAttest(child: ChildProcess, sign: () => Promise<Signing | undefined>): Promise<void> {
  let signing: Signing | undefined;
  try {
    signing = await sign();
  } catch (error) {
    const reason = errorMessage(error);
    console.error(`release sent unsigned: ${reason}`);
    signing = { signed: false, reason };
  }
  if (child.connected) child.send({ kind: 'attested', signing } satisfies ParentMessage, () => undefined);
}

export function runLiveDeploy({ attest, releaseCommit, announceLoosening, onReviewed, signal: stopped, tests, user, sweepUser, onTestsFailed, awaitSwap, timeoutMs, steps = UNTRACED, ...job }: LiveDeployInput): Promise<LiveDeployResult> {
  return new Promise((resolve) => {
    const child = fork(CHILD_PATH, [], { env: childEnv(), execArgv: CHILD_ARGS, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], detached: true });
    const pending: Promise<void>[] = [];
    const ended = new AbortController();
    const work = workTimer(timeoutMs);
    const signal = AbortSignal.any([stopped, work.signal]);
    const testSignal = AbortSignal.any([signal, ended.signal]);
    let result: LiveDeployResult | undefined;
    let failure = '';
    child.on('message', (message: ReviewMessage) => {
      if (message.kind === 'test') {
        pending.push(testCandidate(child, tests, { user, sweepUser, onTestsFailed, steps }, testSignal).catch((error: unknown) => {
          failure = errorMessage(error);
          killGroup(child);
        }));
      }
      else if (message.kind === 'passed') pending.push(answerSwap(child, () => steps.time('swap_wait', async () => (awaitSwap === undefined ? { go: true, kegToken: job.kegToken } : awaitSwap(ended.signal))), work));
      else if (message.kind === 'answered') steps.record({ step: 'review', startMs: message.startMs, endMs: message.endMs, cpuMs: undefined });
      else if (message.kind === 'attest') pending.push(answerAttest(child, async () => attest?.(message.reviewed, releaseCommit)));
      else if (message.kind === 'announce') pending.push(announceLoosening(message.notice).catch((error: unknown) => console.error(`loosening notice not sent: ${errorMessage(error)}`)));
      else if (message.kind === 'reviewed') pending.push(Promise.resolve(message.reviewer).then(onReviewed).catch((error: unknown) => console.error(`reviewer report not recorded: ${errorMessage(error)}`)));
      else result = { code: message.code, output: message.output, reviewer: message.reviewer };
    });
    child.on('error', (error) => {
      failure = errorMessage(error);
    });
    child.on('close', (code) => {
      killGroup(child);
      ended.abort();
      work.pause();
      const lost = { code: 1, output: `self-deploy failed: the review process ended without a result (${signal.aborted ? 'stopped' : `exit ${String(code)}`}) ${failure}`.trim() };
      void Promise.allSettled(pending).then(() => resolve(result ?? lost));
    });
    child.send({ kind: 'job', job: { ...job, reviewerModel: roleModel('release_reviewer') } } satisfies ParentMessage);
    stopOnAbort(child, signal);
  });
}

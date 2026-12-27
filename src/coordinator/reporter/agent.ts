import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CoordUser } from '../../config.js';
import { createAgentReceiverSend, createAgentStartSend } from '../../clients/agent-receiver.js';
import { sleep } from '../../async.js';
import { errorMessage } from '../../errors.js';
import { Redactor } from '../../store/redact.js';
import { checkoutEnv, createCheckout, fillCheckout } from './checkout.js';
import type { Checkout } from './checkout.js';
import { collectFiles } from './collect.js';
import { jobSecretForms, RefusedError } from './contract.js';
import type { Job, SendStart, Start } from './contract.js';
import { takeJobUser } from './job-user.js';
import { report } from './report.js';
import { takeRunToken } from './run-token.js';
import { Spool } from './spool.js';

const START_DEADLINE_MS = 120_000;
const FIRST_RETRY_MS = 200;
const MAX_RETRY_MS = 5_000;
const DEFAULT_SPOOL_ROOT = '/var/tmp';

const redactor = new Redactor();
const redact = (text: string): string => redactor.redact(text);

function log(message: string): void {
  process.stderr.write(`agent: ${redact(message)}\n`);
}

function required(name: string, value: string | undefined): string {
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function tryStart(send: SendStart, canRetry: () => boolean): Promise<Start | undefined> {
  try {
    return await send();
  } catch (error) {
    if (error instanceof RefusedError || !canRetry()) throw error;
    log(`could not start yet, will retry: ${errorMessage(error)}`);
    return undefined;
  }
}

async function requestStart(send: SendStart, stop: AbortSignal): Promise<Start> {
  const deadline = AbortSignal.timeout(START_DEADLINE_MS);
  const canRetry = (): boolean => !stop.aborted && !deadline.aborted;
  let retryMs = FIRST_RETRY_MS;
  for (;;) {
    const started = await tryStart(send, canRetry);
    if (started !== undefined) return started;
    await sleep(retryMs);
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  }
}

function spawnJob(job: Job, user: CoordUser | undefined, checkout: Checkout | undefined): ChildProcess {
  const own = checkout === undefined ? {} : checkoutEnv(checkout);
  const env = { PATH: process.env['PATH'], HOME: homedir(), ...job.env, ...job.secretEnv, ...own };
  const cwd = checkout?.repoDir ?? homedir();
  const child = spawn(job.command, job.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true, ...user });
  child.stdin.on('error', (error) => log(`the command did not read its whole prompt: ${errorMessage(error)}`));
  child.stdin.end(job.prompt);
  return child;
}

interface Prepared {
  checkout?: Checkout;
  startFailure?: string;
}

async function prepare(job: Job, user: CoordUser | undefined): Promise<Prepared> {
  if (job.workspace === undefined && user === undefined) return {};
  try {
    const path = process.env['PATH'] ?? '';
    const checkout = createCheckout({ PATH: path, ...job.env, ...job.secretEnv }, user, user === undefined ? homedir() : tmpdir());
    if (job.workspace !== undefined) await fillCheckout(checkout, job.workspace);
    return { checkout };
  } catch (error) {
    const startFailure = redact(`could not prepare the checkout: ${errorMessage(error)}`);
    log(startFailure);
    return { startFailure };
  }
}

async function main(): Promise<void> {
  const containerToken = required('BULLPEN_RUN_TOKEN', takeRunToken());
  const runId = required('BULLPEN_RUN_ID', process.env['BULLPEN_RUN_ID']);
  const base = required('BULLPEN_AGENT_URL', process.env['BULLPEN_AGENT_URL']).replace(/\/+$/, '');
  const runUrl = `${base}/agent/runs/${runId}`;
  redactor.register(containerToken);
  const user = takeJobUser(process.env, log);
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort());

  const { runToken, job } = await requestStart(createAgentStartSend(`${runUrl}/start`, fetch, containerToken), stop.signal);
  for (const secret of [runToken, ...jobSecretForms(job)]) redactor.register(secret);

  const spoolPath = join(mkdtempSync(join(process.env['BULLPEN_SPOOL_DIR'] ?? DEFAULT_SPOOL_ROOT, '.reporter-')), 'spool');
  const spool = new Spool(spoolPath);
  const send = createAgentReceiverSend(`${runUrl}/records`, fetch, runToken);
  const { checkout, startFailure } = await prepare(job, user);
  const child = stop.signal.aborted || startFailure !== undefined ? undefined : spawnJob(job, user, checkout);
  const collect = checkout === undefined ? undefined : () => collectFiles(checkout, redact);
  await report({ child, spool, spoolPath, runId, send, log, redact, collect, startFailure });
}

main().catch((error: unknown) => {
  log(errorMessage(error));
  process.exitCode = 1;
});

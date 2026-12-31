import { errorMessage } from '../../errors.js';
import { openDatabase } from '../../store/db.js';
import { killProcessGroup, SIGNAL_EXIT_CODE, streamChild } from '../attempt.js';
import type { ChildProcessLike } from '../attempt.js';
import type { SendBatch } from './contract.js';
import { redactFiles } from './files.js';
import type { Files } from './files.js';
import { Delivery } from './delivery.js';
import type { Spool } from './spool.js';

const NEVER_STARTED = 'stopped before the command started';

export interface Report {
  child: ChildProcessLike | undefined;
  spool: Spool;
  spoolPath: string;
  runId: string;
  send: SendBatch;
  log: (message: string) => void;
  redact: (text: string) => string;
  collect?: () => Promise<Files>;
  startFailure?: string;
}

async function record(child: ChildProcessLike, { spool, redact, collect }: Report, delivery: Delivery): Promise<void> {
  let failure: unknown;
  const exit = await streamChild(
    child,
    (text) => {
      try {
        spool.append({ kind: 'line', text: redact(text) });
        delivery.notify();
      } catch (error) {
        failure ??= error;
        killProcessGroup(child, 'SIGKILL');
      }
    },
    redact,
  );
  if (failure !== undefined) throw new Error(`could not save output: ${errorMessage(failure)}`, { cause: failure });
  const redacted = { ...exit };
  for (const field of ['spawnError', 'stdoutError', 'stderrError'] as const) {
    const value = exit[field];
    if (value !== undefined) redacted[field] = redact(value);
  }
  if (collect !== undefined) killProcessGroup(child, 'SIGKILL');
  spool.append({ kind: 'exit', ...redacted, files: await collectOrReport(collect, redact) });
}

async function collectOrReport(collect: Report['collect'], redact: Report['redact']): Promise<Files | undefined> {
  try {
    return await collect?.();
  } catch (error) {
    const problem = `the job's files could not be collected: ${errorMessage(error)}`;
    return redactFiles(redact, { problems: [problem], unsavedCommits: problem });
  }
}

export async function report(run: Report): Promise<void> {
  const { child, spool, spoolPath, runId, send, log } = run;
  const counts = openDatabase(':memory:');
  const retries = { db: counts, now: () => new Date(), tellLost: async (lost: string) => log(`gave up sending ${lost}`), reportError: log };
  const delivery = new Delivery({ spool, runId, send, log, retries });
  if (child !== undefined) {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => killProcessGroup(child, signal));
  }
  const refused = delivery.run().then(
    () => undefined,
    (error: unknown) => {
      if (child !== undefined) killProcessGroup(child, 'SIGKILL');
      return new Error(`delivery stopped, output kept in ${spoolPath}: ${errorMessage(error)}`, { cause: error });
    },
  );
  if (child === undefined) spool.append({ kind: 'exit', code: SIGNAL_EXIT_CODE, spawnError: run.startFailure, stderrTail: NEVER_STARTED });
  else await record(child, run, delivery);
  delivery.finish();
  const failure = await refused;
  spool.close();
  counts.close();
  if (failure !== undefined) throw failure;
}

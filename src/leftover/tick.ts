import { errorMessage } from '../errors.js';
import { cutCredentialShapes } from '../web/client-json.js';
import { decide, stopReason, type Reading } from './rule.js';

export interface Job {
  ticketId: string;
  projectId: string;
  prompt: string;
  writes: boolean;
}

export type Outcome =
  | { kind: 'branch'; branch: string }
  | { kind: 'note'; text: string }
  | { kind: 'nothing' }
  | { kind: 'stopped'; why: string; spared?: boolean };

export interface Claim {
  job: Job;
  handBack(outcome: Outcome): Promise<void>;
}

export interface TickDeps {
  now(): Date;
  halted(): string | undefined;
  meter(): Promise<Reading>;
  handOverSaved(): Promise<void>;
  nextClaim(done: ReadonlySet<string>, early: boolean): Promise<Claim | undefined>;
  work(job: Job, stop: () => Promise<string | undefined>): Promise<Outcome>;
  log(event: Record<string, unknown>): void;
}

const UNREADABLE = 'the ChatGPT usage meter could not be read';
const UNREADABLE_CHECKS_TO_STOP = 3;

async function readOrWhy(deps: TickDeps): Promise<{ reading: Reading } | { why: string }> {
  try {
    return { reading: await deps.meter() };
  } catch (error) {
    return { why: cutCredentialShapes(errorMessage(error)) };
  }
}

function usage(reading: Reading): Record<string, number> {
  return { week: reading.weekUsed, window: reading.windowUsed };
}

function stopCheck(ticketId: string, before: Reading, deps: TickDeps): () => Promise<string | undefined> {
  let failures = 0;
  return async () => {
    const halted = deps.halted();
    if (halted !== undefined) return halted;
    const read = await readOrWhy(deps);
    if ('reading' in read) {
      failures = 0;
      return stopReason(read.reading, before.weekResetsAt);
    }
    failures += 1;
    deps.log({ event: 'unread', ticketId, failures, why: read.why });
    return failures >= UNREADABLE_CHECKS_TO_STOP ? `${UNREADABLE} ${failures} times in a row` : undefined;
  };
}

async function runClaim(claim: Claim, before: Reading, deps: TickDeps): Promise<boolean> {
  const { ticketId } = claim.job;
  deps.log({ event: 'start', ticketId, ...usage(before) });
  let outcome: Outcome;
  try {
    outcome = await deps.work(claim.job, stopCheck(ticketId, before, deps));
    if (outcome.kind === 'stopped' && deps.halted() !== undefined) outcome = { ...outcome, spared: true };
  } catch (error) {
    const why = cutCredentialShapes(errorMessage(error));
    deps.log({ event: 'failed', ticketId, why });
    await claim.handBack({ kind: 'stopped', why });
    return false;
  }
  await claim.handBack(outcome);
  const after = await readOrWhy(deps);
  deps.log({ event: 'end', ticketId, outcome: outcome.kind, ...('reading' in after ? usage(after.reading) : { why: after.why }) });
  return outcome.kind !== 'stopped';
}

export async function tick(deps: TickDeps): Promise<string | undefined> {
  const done = new Set<string>();
  if (deps.halted() === undefined) await deps.handOverSaved();
  for (;;) {
    if (deps.halted() !== undefined) return undefined;
    const read = await readOrWhy(deps);
    if ('why' in read) {
      deps.log({ event: 'idle', reason: UNREADABLE, why: read.why });
      return UNREADABLE;
    }
    const { reading } = read;
    const decision = decide(reading, deps.now());
    const early = decision.early === true;
    const claim = decision.run || early ? await deps.nextClaim(done, early) : undefined;
    if (claim === undefined) {
      deps.log({ event: decision.run ? 'empty' : 'idle', reason: decision.reason, ...usage(reading) });
      return undefined;
    }
    done.add(claim.job.ticketId);
    if (!(await runClaim(claim, reading, deps))) return undefined;
  }
}

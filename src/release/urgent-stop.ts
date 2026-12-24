import { sleepUnlessAborted } from '../async.js';
import type { ReleaseStopCandidate } from '../coordinator/supervisor.js';
import { errorMessage } from '../errors.js';
import type { Notice } from '../messaging/notifier.js';

export interface RunStopper {
  releaseStopCandidates(): ReleaseStopCandidate[];
  stopForRelease(runId: string): boolean;
  whenIdle(runId: string): Promise<void>;
}

export interface UrgentStopDeps {
  supervisor: RunStopper;
  notify: ((notice: Notice) => Promise<unknown>) | undefined;
  log: (kind: 'deploy' | 'error', payload: Record<string, unknown>) => void;
  settleMs: number;
  signal: AbortSignal;
}

const NOTICE_SENT = 'sent';

function stoppingText(runs: readonly ReleaseStopCandidate[]): string[] {
  if (runs.length === 0) return [];
  const named = runs.map((run) => run.ticket).join(', ');
  return [`Bullpen is stopping these active runs to release now: ${named}. Their work is kept, and their tickets go back in the queue; they do not count as failed.`];
}

function finishingText(runs: readonly ReleaseStopCandidate[]): string[] {
  if (runs.length === 0) return [];
  const named = runs.map((run) => `${run.ticket} (${run.finishesFirst ?? ''})`).join(', ');
  return [`These cannot be stopped safely, so the release waits for them: ${named}.`];
}

export class UrgentStop {
  private covered: ReadonlySet<string> | undefined;
  private readonly toldFinishing = new Set<string>();

  constructor(private readonly deps: UrgentStopDeps) {}

  async stopRuns(): Promise<void> {
    const candidates = this.deps.supervisor.releaseStopCandidates();
    this.covered ??= new Set(candidates.map((run) => run.runId));
    const covered = this.covered;
    const runs = candidates.filter((run) => covered.has(run.runId));
    const stopping = runs.filter((run) => run.finishesFirst === undefined);
    const finishing = runs.filter((run) => run.finishesFirst !== undefined && !this.toldFinishing.has(run.runId));
    const text = [...stoppingText(stopping), ...finishingText(finishing)].join(' ');
    if (text === '' || !(await this.showKevin(text))) return;
    for (const run of finishing) this.toldFinishing.add(run.runId);
    const stopped = stopping.filter((run) => this.deps.supervisor.stopForRelease(run.runId));
    this.deps.log('deploy', { stage: 'release_runs_stopped', stopped: stopped.map((run) => run.ticket), finishing: runs.filter((run) => !stopped.includes(run)).map((run) => run.ticket) });
    await this.settled(stopped);
  }

  private async showKevin(text: string): Promise<boolean> {
    try {
      return (await this.deps.notify?.({ kind: 'command_reply', message: 'release.now_stopping', text, storedText: text })) === NOTICE_SENT;
    } catch (error) {
      this.deps.log('error', { stage: 'release_now_stopping', message: errorMessage(error) });
      return false;
    }
  }

  private async settled(stopped: readonly ReleaseStopCandidate[]): Promise<void> {
    const ended = new AbortController();
    const allEnded = Promise.all(stopped.map((run) => this.deps.supervisor.whenIdle(run.runId))).finally(() => ended.abort());
    await Promise.race([allEnded, sleepUnlessAborted(this.deps.settleMs, AbortSignal.any([this.deps.signal, ended.signal]))]);
  }
}

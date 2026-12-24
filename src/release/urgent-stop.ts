import { sleepUnlessAborted } from '../async.js';
import type { ReleaseStopCandidate } from '../coordinator/supervisor.js';
import { errorMessage } from '../errors.js';
import type { Notice } from '../messaging/notifier.js';
import { SHIP_CONFIRM_COMMAND } from '../ship-command.js';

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
const SHORT_ID_CHARS = 8;
export const NOTHING_TO_CONFIRM_REPLY = 'Nothing is waiting for your confirmation, so nothing was stopped. Type /ship now to see the active runs.';

function shortIdOf(run: ReleaseStopCandidate): string {
  return `run-${run.runId.slice(0, SHORT_ID_CHARS)}`;
}

function ticketsOf(runs: readonly ReleaseStopCandidate[]): string {
  return runs.map((run) => run.ticket).join(', ');
}

function finishingText(runs: readonly ReleaseStopCandidate[]): string[] {
  if (runs.length === 0) return [];
  const named = runs.map((run) => `${run.ticket} (${run.finishesFirst ?? ''})`).join(', ');
  return [`These cannot be stopped safely, so the release waits for them: ${named}.`];
}

function listText(stoppable: readonly ReleaseStopCandidate[], finishing: readonly ReleaseStopCandidate[]): string {
  if (stoppable.length === 0) return finishingText(finishing).join('');
  const named = stoppable.map((run) => `${run.ticket} (${shortIdOf(run)})`).join(', ');
  return [
    `To release now, Bullpen would stop these active runs: ${named}. Their work is kept, their tickets go back in the queue, and they do not count as failed.`,
    ...finishingText(finishing),
    `Nothing is stopped until you send this line; leave out any run that should go on:\n${SHIP_CONFIRM_COMMAND} ${stoppable.map(shortIdOf).join(' ')}`,
  ].join('\n\n');
}

function stoppedText(runs: readonly ReleaseStopCandidate[]): string[] {
  if (runs.length === 0) return [];
  return [`Bullpen stopped ${ticketsOf(runs)}. Their work is kept, and their tickets are back in the queue.`];
}

export class UrgentStop {
  private listed: readonly ReleaseStopCandidate[] | undefined;
  private readonly confirmed = new Set<string>();
  private readonly toldFinishing = new Set<string>();

  constructor(private readonly deps: UrgentStopDeps) {}

  hasWork(): boolean {
    return this.listed === undefined ? this.deps.supervisor.releaseStopCandidates().length > 0 : this.confirmedRuns().length > 0;
  }

  async listOrStopRuns(): Promise<void> {
    if (this.listed === undefined) await this.listRuns();
    else await this.stopConfirmedRuns();
  }

  confirm(shortIds: readonly string[]): string | undefined {
    const listed = this.listed;
    if (listed === undefined || listed.length === 0) return NOTHING_TO_CONFIRM_REPLY;
    const unknown = shortIds.filter((shortId) => !listed.some((run) => shortIdOf(run) === shortId));
    if (unknown.length > 0) return `Nothing was stopped: ${unknown.join(', ')} was not in the list. Type /ship now for a new one.`;
    for (const run of listed) if (shortIds.includes(shortIdOf(run))) this.confirmed.add(run.runId);
    return undefined;
  }

  private confirmedRuns(): ReleaseStopCandidate[] {
    return this.deps.supervisor.releaseStopCandidates().filter((run) => this.confirmed.has(run.runId));
  }

  private async listRuns(): Promise<void> {
    const runs = this.deps.supervisor.releaseStopCandidates();
    const stoppable = runs.filter((run) => run.finishesFirst === undefined);
    const finishing = runs.filter((run) => run.finishesFirst !== undefined);
    if (!(await this.tellKevin(listText(stoppable, finishing)))) return;
    this.listed = stoppable;
    this.deps.log('deploy', { stage: 'release_runs_listed', runs: stoppable.map((run) => run.runId), finishing: finishing.map((run) => run.runId) });
  }

  private async stopConfirmedRuns(): Promise<void> {
    const stopped = this.confirmedRuns().filter((run) => this.deps.supervisor.stopForRelease(run.runId));
    const finishing = this.confirmedRuns().filter((run) => run.finishesFirst !== undefined && !this.toldFinishing.has(run.runId));
    for (const run of finishing) this.toldFinishing.add(run.runId);
    const text = [...stoppedText(stopped), ...finishingText(finishing)].join(' ');
    if (text === '') return;
    this.deps.log('deploy', { stage: 'release_runs_stopped', stopped: stopped.map((run) => run.runId), finishing: finishing.map((run) => run.runId) });
    await this.tellKevin(text);
    await this.settled(stopped);
  }

  private async tellKevin(text: string): Promise<boolean> {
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

import { sleepUnlessAborted } from '../async.js';
import type { UnsureCommand } from '../coordinator/run-commands.js';
import type { ReleaseStopCandidate } from '../coordinator/supervisor.js';
import { errorMessage } from '../errors.js';
import type { Notice } from '../messaging/notifier.js';
import { SHIP_CONFIRM_COMMAND } from '../ship-command.js';

export interface RunStopper {
  releaseStopCandidates(): ReleaseStopCandidate[];
  stopForRelease(runId: string, acceptedCommands: readonly UnsureCommand[]): boolean;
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
const SHOWN_COMMAND_CHARS = 80;
const SHOWN_COMMANDS = 3;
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

function shownCommand({ text, tooLong }: UnsureCommand): string {
  const line = text.replace(/[\s`]+/g, ' ');
  const hidden = line.length - SHOWN_COMMAND_CHARS;
  const shown = hidden > 0 ? `${line.slice(0, SHOWN_COMMAND_CHARS)}... (${hidden} more characters)` : line;
  return tooLong ? `- cannot check, the command is too long: ${shown}` : `- ${shown}`;
}

function unsureRunText(run: ReleaseStopCandidate): string {
  const hidden = run.notKnownSafe.length - SHOWN_COMMANDS;
  return [
    `${run.ticket} (${shortIdOf(run)}):`,
    ...run.notKnownSafe.slice(0, SHOWN_COMMANDS).map(shownCommand),
    ...(hidden > 0 ? [`- and ${hidden} more command${hidden === 1 ? '' : 's'}`] : []),
  ].join('\n');
}

function safeText(runs: readonly ReleaseStopCandidate[]): string[] {
  if (runs.length === 0) return [];
  const named = runs.map((run) => `${run.ticket} (${shortIdOf(run)})`).join(', ');
  return [
    `To release now, Bullpen would stop these active runs: ${named}. Their work is kept, their tickets go back in the queue, and they do not count as failed.`,
    `Nothing is stopped until you send this line; leave out any run that should go on:\n${SHIP_CONFIRM_COMMAND} ${runs.map(shortIdOf).join(' ')}`,
  ];
}

function warningText(runs: readonly ReleaseStopCandidate[]): string[] {
  if (runs.length === 0) return [];
  const named = runs.map(unsureRunText).join('\n');
  return [`Warning: Bullpen does not know that these are safe to stop because of the commands below, which are running or may have left something running. Stopping one may leave a change half done. Each goes on unless you name its id after ${SHIP_CONFIRM_COMMAND}:\n${named}`];
}

function listText(runs: readonly ReleaseStopCandidate[]): string {
  const stoppable = runs.filter((run) => run.finishesFirst === undefined);
  return [
    ...safeText(stoppable.filter((run) => run.notKnownSafe.length === 0)),
    ...warningText(stoppable.filter((run) => run.notKnownSafe.length > 0)),
    ...finishingText(runs.filter((run) => run.finishesFirst !== undefined)),
  ].join('\n\n');
}

function busyText(runs: readonly ReleaseStopCandidate[]): string[] {
  if (runs.length === 0) return [];
  const named = runs.map(unsureRunText).join('\n');
  return [`These have started a command since the list that Bullpen does not know is safe to stop. Each is stopped once that ends; to stop it now, type /ship now for a new list.\n${named}`];
}

function stoppedText(runs: readonly ReleaseStopCandidate[]): string[] {
  if (runs.length === 0) return [];
  return [`Bullpen stopped ${ticketsOf(runs)}. Their work is kept, and their tickets are back in the queue.`];
}

export class UrgentStop {
  private listed: readonly ReleaseStopCandidate[] | undefined;
  private readonly confirmed = new Map<string, ReleaseStopCandidate>();
  private readonly toldWaiting = new Set<string>();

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
    for (const run of listed) if (shortIds.includes(shortIdOf(run))) this.confirmed.set(run.runId, run);
    return undefined;
  }

  private confirmedRuns(): ReleaseStopCandidate[] {
    return this.deps.supervisor.releaseStopCandidates().filter((run) => this.confirmed.has(run.runId));
  }

  private async listRuns(): Promise<void> {
    const runs = this.deps.supervisor.releaseStopCandidates();
    if (!(await this.tellKevin(listText(runs)))) return;
    this.listed = runs.filter((run) => run.finishesFirst === undefined);
    this.deps.log('deploy', { stage: 'release_runs_listed', runs: this.listed.map((run) => run.runId) });
  }

  private async stopConfirmedRuns(): Promise<void> {
    const stopped = this.confirmedRuns().filter((run) => this.deps.supervisor.stopForRelease(run.runId, this.confirmed.get(run.runId)?.notKnownSafe ?? []));
    const waiting = this.confirmedRuns().filter((run) => !this.toldWaiting.has(run.runId) && !stopped.some((other) => other.runId === run.runId));
    for (const run of waiting) this.toldWaiting.add(run.runId);
    const text = [
      ...stoppedText(stopped),
      ...finishingText(waiting.filter((run) => run.finishesFirst !== undefined)),
      ...busyText(waiting.filter((run) => run.finishesFirst === undefined)),
    ].join('\n\n');
    if (text === '') return;
    this.deps.log('deploy', { stage: 'release_runs_stopped', stopped: stopped.map((run) => run.runId), waiting: waiting.map((run) => run.runId) });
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

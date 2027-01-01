import { sleepUnlessAborted } from '../async.js';
import type { UnsureCommand } from '../coordinator/run-commands.js';
import type { ReleaseStopCandidate } from '../coordinator/supervisor.js';
import { errorMessage } from '../errors.js';
import type { Notice } from '../messaging/notifier.js';
import type { UrgentState } from './now-store.js';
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
  save: (state: UrgentState) => void;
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

function confirmIdOf(run: ReleaseStopCandidate): string {
  return `run-${run.runId}`;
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
  return [`Safe to stop: ${named}.`];
}

function warningText(runs: readonly ReleaseStopCandidate[]): string[] {
  if (runs.length === 0) return [];
  const named = runs.map(unsureRunText).join('\n');
  return [`Warning: Bullpen does not know that these are safe to stop because of the commands below, which are running or may have left something running. Stopping one may leave a deploy half done.\n${named}`];
}

function confirmLine(runs: readonly ReleaseStopCandidate[]): string {
  return [SHIP_CONFIRM_COMMAND, ...runs.map(confirmIdOf)].join(' ');
}

function confirmText(safe: readonly ReleaseStopCandidate[], unsure: readonly ReleaseStopCandidate[]): string {
  const everyRun = [...safe, ...unsure];
  if (everyRun.length === 0) return 'No active run can be stopped.';
  const kept = 'Nothing is stopped until you do. A stopped run keeps its work, and its ticket goes back in the queue.';
  if (unsure.length === 0) return `Send this line to stop them and release now. ${kept}\n\n${confirmLine(safe)}`;
  if (safe.length === 0) return `No active run is known to be safe to stop. Send this line to stop the runs in the warning anyway. ${kept}\n\n${confirmLine(unsure)}`;
  return `Send one of these lines. The first stops only the safe runs. The second also stops the runs in the warning. ${kept}\n\n${confirmLine(safe)}\n${confirmLine(everyRun)}`;
}

function listText(runs: readonly ReleaseStopCandidate[]): string {
  if (runs.length === 0) return 'No runs are active, so nothing needs to be stopped.';
  const stoppable = runs.filter((run) => run.finishesFirst === undefined);
  const safe = stoppable.filter((run) => run.notKnownSafe.length === 0);
  const unsure = stoppable.filter((run) => run.notKnownSafe.length > 0);
  return [
    ...safeText(safe),
    ...warningText(unsure),
    ...finishingText(runs.filter((run) => run.finishesFirst !== undefined)),
    confirmText(safe, unsure),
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

type StoredRun = UrgentState['confirmed'][number];

function storedOf({ runId, ticket, finishesFirst, notKnownSafe }: ReleaseStopCandidate): StoredRun {
  return { runId, ticket, finishesFirst, notKnownSafe: [...notKnownSafe] };
}

function candidateOf({ runId, ticket, finishesFirst, notKnownSafe }: StoredRun): ReleaseStopCandidate {
  return { runId, ticket, finishesFirst, notKnownSafe: [...notKnownSafe] };
}

export class UrgentStop {
  private listed: readonly ReleaseStopCandidate[] | undefined;
  private readonly confirmed = new Map<string, ReleaseStopCandidate>();
  private readonly toldWaiting = new Set<string>();

  private unchecked = false;

  constructor(private readonly deps: UrgentStopDeps, saved?: UrgentState) {
    if (saved?.listed === undefined) return;
    this.listed = saved.listed.map(candidateOf);
    for (const run of saved.confirmed.map(candidateOf)) this.confirmed.set(run.runId, run);
    this.unchecked = true;
  }

  hasWork(): boolean {
    if (this.listed === undefined || this.unchecked) return true;
    return this.confirmedRuns().some((run) => run.finishesFirst === undefined || !this.toldWaiting.has(run.runId));
  }

  hasListed(): boolean {
    return this.listed !== undefined;
  }

  async listOrStopRuns(): Promise<void> {
    this.forgetEndedRuns();
    if (this.listed === undefined) await this.listRuns();
    else await this.stopConfirmedRuns();
  }

  confirm(ids: readonly string[]): string | undefined {
    const listed = this.listed;
    if (listed === undefined || listed.length === 0) return NOTHING_TO_CONFIRM_REPLY;
    const unknown = ids.filter((id) => !listed.some((run) => confirmIdOf(run) === id));
    if (unknown.length > 0) return `Nothing was stopped: ${unknown.join(', ')} was not in the list. Type /ship now for a new one.`;
    for (const run of listed) if (ids.includes(confirmIdOf(run))) this.confirmed.set(run.runId, run);
    this.save();
    return undefined;
  }

  save(): void {
    this.deps.save({ listed: this.listed?.map(storedOf), confirmed: [...this.confirmed.values()].map(storedOf) });
  }

  private forgetEndedRuns(): void {
    if (!this.unchecked) return;
    this.unchecked = false;
    const active = this.deps.supervisor.releaseStopCandidates();
    const stillListed = active.some((run) => this.listed?.some((listed) => listed.runId === run.runId));
    if (active.length === 0 || stillListed) return;
    this.listed = undefined;
    this.confirmed.clear();
    this.save();
  }

  private confirmedRuns(): ReleaseStopCandidate[] {
    return this.deps.supervisor.releaseStopCandidates().filter((run) => this.confirmed.has(run.runId));
  }

  private async listRuns(): Promise<void> {
    const runs = this.deps.supervisor.releaseStopCandidates();
    if (!(await this.tellKevin(listText(runs)))) return;
    this.listed = runs.filter((run) => run.finishesFirst === undefined);
    this.save();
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

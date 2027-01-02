import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { isAbsolute, relative } from 'node:path';
import { errorMessage } from '../errors.js';
import { headCommitOf } from './checkout-head.js';
import { isPlainRead } from './run-commands.js';
import type { BackgroundEnd, ParsedLine, ToolResult } from './stream.js';
import { mayOverwrite, readsOnly, readSuiteCommand } from './suite-command.js';
import type { SuiteCommand } from './suite-command.js';

export const SUITE_RUN_EVENT = 'suite_run';
const CPU_LIMIT_FILE = '/sys/fs/cgroup/cpu.max';
const MAX_FAILING_NAMES = 10;
const MAX_NAME_CHARS = 160;
const FAILING_NAMES: readonly RegExp[] = [
  /^\s*✖ (.+?)(?: \([\d.]+ms\))?$/gmu,
  /^\s*not ok \d+ - (.+)$/gm,
  /^\s*[✕×] (.+?)(?: \(?[\d.]+ ?m?s\)?)?$/gmu,
  /^FAILED (\S+::[^\n]+?)(?: - .*)?$/gm,
];
const NOT_A_TEST_NAME = /^failing tests:$|\.test\.[cm]?[jt]sx?$/;
const FAILED_COUNT: readonly RegExp[] = [/^(?:ℹ|#) fail (\d+)$/gmu, /^(?:=+ |\s*Tests:?\s+|(?=\d))(?:[^\n]*?[ ,|])?(\d+) failed\b/gm];
const SUMMARY_LINE_PASSED = /^(?:=+ |\s*Tests:?\s+|(?=\d))(?:[^\n]*?[ ,|])?(\d+) passed\b/gm;
const PASSED_COUNT: readonly RegExp[] = [/^(?:ℹ|#) pass (\d+)$/gmu, SUMMARY_LINE_PASSED];
const PRINTED_EXIT = /^\W*(?:exit|rc|status)(?: code| status)?\W*(\d+)\W*$/gim;
const STOPPED = /timed out|\[bullpen\]|interrupted|\bexit code 1(?:37|43)\b/i;
const READ_LINE_NUMBER = /^ *\d+[\t→]/gm;
const TIMED_OUT_EXIT = 124;
const FIRST_SIGNAL_EXIT = 128;

export type SuiteOutcome = 'passed' | 'failed' | 'unknown';
export type ChangeSinceFailure = 'none' | 'edited' | 'unclear';

export interface SuiteRunRecord {
  full: boolean;
  outcome: SuiteOutcome;
  durationMs: number | null;
  runner: string;
  shared: boolean;
  tests: number | null;
  failing: string[];
  commit: string | null;
  commitUnread?: string;
  background?: true;
  editedDuring?: true;
  afterFailure?: { change: ChangeSinceFailure; failing: string[] };
}

type Checkout = Pick<SuiteRunRecord, 'commit' | 'commitUnread'>;

interface OpenSuite {
  command: SuiteCommand;
  order: number;
  startedAtMs: number;
  shared: boolean;
  change: ChangeSinceFailure;
  checkout: Checkout;
  edited: boolean;
  logs: string[];
}

interface SuiteResult {
  outcome: SuiteOutcome;
  text: string;
  background: boolean;
}

export function runnerName(read: (path: string) => string = (path) => readFileSync(path, 'utf8')): string {
  return `${process.platform} ${process.arch}, Node ${process.versions.node.split('.')[0] ?? ''}, ${cpuLimit(read)} CPUs`;
}

function cpuLimit(read: (path: string) => string): number {
  try {
    const [quota, period] = read(CPU_LIMIT_FILE).trim().split(' ').map(Number);
    if (quota !== undefined && period !== undefined && quota > 0 && period > 0) return Math.round((quota / period) * 10) / 10;
  } catch {
    return availableParallelism();
  }
  return availableParallelism();
}

function lastCount(output: string, patterns: readonly RegExp[]): number | undefined {
  for (const pattern of patterns) {
    const found = [...output.matchAll(pattern)].at(-1)?.[1];
    if (found !== undefined) return Number(found);
  }
  return undefined;
}

function failingNames(output: string): string[] {
  const names = FAILING_NAMES.flatMap((pattern) => [...output.matchAll(pattern)].map((match) => (match[1] ?? '').trim()));
  return [...new Set(names)].filter((name) => name !== '' && !NOT_A_TEST_NAME.test(name)).slice(0, MAX_FAILING_NAMES).map((name) => name.slice(0, MAX_NAME_CHARS));
}

function shownOutcome(text: string, printsExit: boolean): SuiteOutcome {
  const failed = lastCount(text, FAILED_COUNT);
  const exit = printsExit ? lastCount(text, [PRINTED_EXIT]) : undefined;
  if ((failed ?? 0) > 0 || (exit ?? 0) > 0) return 'failed';
  return failed === undefined && exit === undefined ? 'unknown' : 'passed';
}

function outcomeOf(result: ToolResult, command: SuiteCommand): SuiteOutcome {
  const failed = lastCount(result.text, FAILED_COUNT) ?? 0;
  if (result.isError) return failed === 0 && (command.othersMayFail || STOPPED.test(result.text)) ? 'unknown' : 'failed';
  if (command.zeroMeansPass) return 'passed';
  const shown = shownOutcome(result.text, command.printsExit);
  return shown === 'unknown' && lastCount(result.text, [SUMMARY_LINE_PASSED]) !== undefined ? 'passed' : shown;
}

function exitOutcomeOf({ exitCode }: BackgroundEnd, command: SuiteCommand): SuiteOutcome {
  if (exitCode === undefined || exitCode === TIMED_OUT_EXIT || exitCode >= FIRST_SIGNAL_EXIT) return 'unknown';
  if (exitCode === 0) return command.zeroMeansPass ? 'passed' : 'unknown';
  return command.othersMayFail ? 'unknown' : 'failed';
}

function checkoutOf(dir: string | undefined): Checkout {
  if (dir === undefined) return { commit: null };
  const head = headCommitOf(dir);
  return head.read ? { commit: head.value } : { commit: null, commitUnread: errorMessage(head.error) };
}

function isInside(checkoutDir: string | undefined, path: string): boolean {
  if (checkoutDir === undefined || !isAbsolute(path)) return true;
  const inner = relative(checkoutDir, path);
  return !inner.startsWith('..') && !isAbsolute(inner);
}

const CHANGE_RANK: readonly ChangeSinceFailure[] = ['none', 'unclear', 'edited'];

export class SuiteRuns {
  private readonly open = new Map<string, OpenSuite>();
  private readonly background = new Map<string, OpenSuite>();
  private readonly logReads = new Set<string>();
  private unread: OpenSuite | undefined;
  private unresolvedFailures: string[] | undefined;
  private change: ChangeSinceFailure = 'none';
  private lastFull: SuiteOutcome = 'unknown';
  private lastOrder = 0;
  private starts = 0;

  constructor(private readonly runner: string = runnerName()) {}

  observe(parsed: ParsedLine, testCommand: string, nowMs: number, activeRuns: number, checkoutDir?: string): SuiteRunRecord[] {
    if (testCommand === '') return [];
    if (parsed.editedPaths.length > 0) this.edited(parsed.editedPaths, checkoutDir);
    if (parsed.subagentIds.length > 0) this.noteChange('unclear');
    if (activeRuns > 1) for (const suite of [...this.open.values(), ...this.background.values()]) suite.shared = true;
    for (const { id, path } of parsed.readFiles) if (this.unread?.logs.includes(path) === true) this.logReads.add(id);
    for (const { id, command } of parsed.startedCommands) {
      this.followLogs(id, command);
      this.started(id, command, testCommand, { startedAtMs: nowMs, shared: activeRuns > 1, checkoutDir });
    }
    return [
      ...parsed.toolResults.flatMap((result) => this.returned(result, parsed.backgroundedIds.includes(result.id), nowMs)),
      ...parsed.backgroundEnds.flatMap((end) => this.backgroundEnded(end, nowMs)),
    ];
  }

  passed(): boolean {
    return this.lastFull === 'passed';
  }

  failed(): boolean {
    return this.lastFull === 'failed';
  }

  attemptEnded(): void {
    this.open.clear();
    this.background.clear();
    this.logReads.clear();
    this.unread = undefined;
    this.noteChange('unclear');
  }

  private noteChange(change: ChangeSinceFailure): void {
    if (CHANGE_RANK.indexOf(change) > CHANGE_RANK.indexOf(this.change)) this.change = change;
  }

  private edited(paths: readonly string[], checkoutDir: string | undefined): void {
    this.noteChange('edited');
    if (this.unread !== undefined) this.unread.logs = this.unread.logs.filter((log) => !paths.includes(log));
    if (!paths.some((path) => isInside(checkoutDir, path))) return;
    for (const suite of [...this.open.values(), ...this.background.values()]) suite.edited = true;
  }

  private started(id: string | undefined, command: string, testCommand: string, start: { startedAtMs: number; shared: boolean; checkoutDir: string | undefined }): void {
    const suite = readSuiteCommand(command, testCommand);
    if (!suite.full && !isPlainRead(command)) this.noteChange('unclear');
    if (id === undefined || (!suite.full && !command.includes(testCommand))) return;
    this.starts += 1;
    this.open.set(id, { startedAtMs: start.startedAtMs, shared: start.shared, command: suite, order: this.starts, change: this.change, checkout: checkoutOf(start.checkoutDir), edited: false, logs: [...suite.logs] });
    if (suite.full) this.change = 'none';
  }

  private followLogs(id: string | undefined, command: string): void {
    for (const suite of this.background.values()) suite.logs = suite.logs.filter((log) => !mayOverwrite(command, log));
    if (this.unread === undefined) return;
    this.unread.logs = this.unread.logs.filter((log) => !mayOverwrite(command, log));
    if (id !== undefined && this.unread.logs.some((log) => readsOnly(command, log))) this.logReads.add(id);
  }

  private returned(result: ToolResult, backgrounded: boolean, nowMs: number): SuiteRunRecord[] {
    if (this.logReads.delete(result.id) && !result.isError && !backgrounded) this.logRead(result.text);
    const suite = this.open.get(result.id);
    this.open.delete(result.id);
    if (suite === undefined) return [];
    if (!backgrounded) return [this.ended(suite, { outcome: outcomeOf(result, suite.command), text: result.text, background: false }, nowMs)];
    this.background.set(result.id, suite);
    if (suite.command.full) this.settle(suite, 'unknown');
    return [];
  }

  private backgroundEnded(end: BackgroundEnd, nowMs: number): SuiteRunRecord[] {
    const suite = this.background.get(end.id);
    this.background.delete(end.id);
    if (suite === undefined) return [];
    const outcome = exitOutcomeOf(end, suite.command);
    if (suite.command.full && end.exitCode === 0 && outcome === 'unknown') {
      if (end.outputFile !== undefined) suite.logs.push(end.outputFile);
      this.unread = suite;
    }
    return [this.ended(suite, { outcome, text: '', background: true }, nowMs)];
  }

  private logRead(text: string): void {
    if (this.unread === undefined) return;
    const outcome = shownOutcome(text.replace(READ_LINE_NUMBER, ''), this.unread.command.printsExit);
    if (outcome !== 'unknown') this.settle(this.unread, outcome);
  }

  private settle(suite: OpenSuite, outcome: SuiteOutcome): void {
    if (suite.order < this.lastOrder) return;
    this.lastOrder = suite.order;
    this.lastFull = outcome === 'passed' && suite.edited ? 'unknown' : outcome;
  }

  private ended(suite: OpenSuite, { outcome, text, background }: SuiteResult, nowMs: number): SuiteRunRecord {
    const failing = outcome === 'failed' ? failingNames(text) : [];
    const passed = lastCount(text, PASSED_COUNT);
    const record: SuiteRunRecord = {
      full: suite.command.full, outcome, failing, runner: this.runner, shared: suite.shared, ...suite.checkout,
      durationMs: suite.command.othersTakeTime ? null : nowMs - suite.startedAtMs,
      tests: passed === undefined ? null : passed + (lastCount(text, FAILED_COUNT) ?? 0),
      ...(background ? { background } : {}),
      ...(suite.edited ? { editedDuring: true } : {}),
    };
    if (!suite.command.full) return record;
    this.settle(suite, outcome);
    if (outcome === 'unknown') {
      this.noteChange(suite.change);
      this.noteChange('unclear');
      return record;
    }
    const before = this.unresolvedFailures;
    this.unresolvedFailures = outcome === 'passed' ? undefined : [...new Set([...failing, ...(before ?? [])])].slice(0, MAX_FAILING_NAMES);
    return before === undefined ? record : { ...record, afterFailure: { change: suite.change, failing: before } };
  }
}

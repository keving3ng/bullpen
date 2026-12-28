import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { isPlainRead, shellEffectOf } from './run-commands.js';
import type { ParsedLine, ToolResult } from './stream.js';

export const SUITE_RUN_EVENT = 'suite_run';
const CPU_LIMIT_FILE = '/sys/fs/cgroup/cpu.max';
const MAX_FAILING_NAMES = 10;
const MAX_NAME_CHARS = 160;
const BEFORE_THE_SUITE = /^(?:(?:cd [\w./~-]+|umask \d+|set -o pipefail) ?(?:&&|;) ?)*(?:time )?/;
const EDITS_IN_PLACE = /\s(?:-i|--in-place)/;
const PRINTED_COMMITS: readonly RegExp[] = [
  /^\[[^\]\n]* ([0-9a-f]{7,40})\] /gm,
  /^[ +]*[0-9a-f]{7,40}\.{2,3}([0-9a-f]{7,40})\s+\S+\s+-> /gm,
];
const REDIRECT = /\d?>&\d|&?\d?>{1,2} ?[\w./~$-]+/g;
const OUTPUT_READERS: readonly string[] = ['cat', 'echo', 'grep', 'head', 'rg', 'sed', 'tail', 'tee', 'wc'];
const FAILING_NAMES: readonly RegExp[] = [
  /^\s*✖ (.+?)(?: \([\d.]+ms\))?$/gmu,
  /^\s*not ok \d+ - (.+)$/gm,
  /^\s*[✕×] (.+?)(?: \(?[\d.]+ ?m?s\)?)?$/gmu,
  /^FAILED (\S+::[^\n]+?)(?: - .*)?$/gm,
];
const NOT_A_TEST_NAME = /^failing tests:$|\.test\.[cm]?[jt]sx?$/;
const FAILED_COUNT: readonly RegExp[] = [/^(?:ℹ|#) fail (\d+)$/gmu, /^(?:=+ |\s*Tests:?\s+|(?=\d))(?:[^\n]*?[ ,|])?(\d+) failed\b/gm];
const PASSED_COUNT: readonly RegExp[] = [/^(?:ℹ|#) pass (\d+)$/gmu, /^(?:=+ |\s*Tests:?\s+|(?=\d))(?:[^\n]*?[ ,|])?(\d+) passed\b/gm];
const PRINTED_EXIT = /^\W*(?:exit|rc|status)(?: code| status)?\W*(\d+)\W*$/gim;
const QUOTED = /'[^']*'|"[^"]*"/g;
const STOPPED = /timed out|\[bullpen\]|interrupted|\bexit code 1(?:37|43)\b/i;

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
  afterFailure?: { change: ChangeSinceFailure; failing: string[] };
}

interface OpenSuite {
  full: boolean;
  exitHidden: boolean;
  startedAtMs: number;
  shared: boolean;
  change: ChangeSinceFailure;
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

export function readSuiteCommand(command: string, testCommand: string): { full: boolean; exitHidden: boolean } {
  const suite = command.trim().replace(BEFORE_THE_SUITE, '');
  if (!suite.startsWith(testCommand)) return { full: false, exitHidden: true };
  const rest = suite.slice(testCommand.length).replace(QUOTED, 'quoted').replace(REDIRECT, ' ').trim();
  if (rest === '') return { full: true, exitHidden: false };
  const [first = '', ...readers] = rest.split(/\|\||&&|[|;\n]/).map((part) => part.trim());
  const full = first === '' && readers.every((reader) => OUTPUT_READERS.includes(reader.split(' ')[0] ?? '') && !EDITS_IN_PLACE.test(reader));
  return { full, exitHidden: true };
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

function outcomeOf(result: ToolResult, exitHidden: boolean): SuiteOutcome {
  const failed = lastCount(result.text, FAILED_COUNT);
  if (result.isError) return failed === undefined && STOPPED.test(result.text) ? 'unknown' : 'failed';
  if (!exitHidden) return 'passed';
  const failures = failed ?? lastCount(result.text, [PRINTED_EXIT]);
  if (failures !== undefined) return failures === 0 ? 'passed' : 'failed';
  return lastCount(result.text, PASSED_COUNT) === undefined ? 'unknown' : 'passed';
}

const CHANGE_RANK: readonly ChangeSinceFailure[] = ['none', 'unclear', 'edited'];

function printedCommits(text: string): string[] {
  return PRINTED_COMMITS.flatMap((pattern) => [...text.matchAll(pattern)].map(([, commit = '']) => commit));
}

export class SuiteRuns {
  private readonly open = new Map<string, OpenSuite>();
  private unresolvedFailures: string[] | undefined;
  private change: ChangeSinceFailure = 'none';

  private lastFull: SuiteOutcome | undefined;
  private editedSinceFull = false;
  private head: string | undefined;
  private readonly committing = new Map<string, boolean>();
  private readonly tested = new Set<string>();

  constructor(private readonly runner: string = runnerName()) {}

  observe(parsed: ParsedLine, testCommand: string, nowMs: number, activeRuns: number): SuiteRunRecord[] {
    if (testCommand === '') return [];
    if (parsed.editedPaths.length > 0) {
      this.noteChange('edited');
      this.treeChanged();
    }
    if (parsed.subagentIds.length > 0) {
      this.noteChange('unclear');
      this.treeChanged();
    }
    if (activeRuns > 1) for (const suite of this.open.values()) suite.shared = true;
    for (const { id, command } of parsed.startedCommands) this.started(id, command, testCommand, nowMs, activeRuns > 1);
    for (const result of parsed.toolResults) this.recordCommits(result);
    return parsed.toolResults.flatMap((result) => {
      const suite = this.open.get(result.id);
      this.open.delete(result.id);
      return suite === undefined ? [] : [this.ended(suite, result, parsed.backgroundedIds.includes(result.id), nowMs)];
    });
  }

  testedCommits(): string[] {
    return [...this.tested];
  }

  private treeChanged(): void {
    this.editedSinceFull = true;
    this.head = undefined;
  }

  private treeIsTested(): boolean {
    return this.lastFull === 'passed' && !this.editedSinceFull;
  }

  private recordCommits({ id, text }: ToolResult): void {
    const wasTested = this.committing.get(id);
    if (!this.committing.delete(id)) return;
    for (const commit of printedCommits(text)) {
      this.head = commit;
      if (wasTested === true) this.tested.add(commit);
    }
  }

  attemptEnded(): void {
    this.open.clear();
    this.noteChange('unclear');
  }

  private noteChange(change: ChangeSinceFailure): void {
    if (CHANGE_RANK.indexOf(change) > CHANGE_RANK.indexOf(this.change)) this.change = change;
  }

  private started(id: string | undefined, command: string, testCommand: string, nowMs: number, shared: boolean): void {
    const { full, exitHidden } = readSuiteCommand(command, testCommand);
    if (!full && !isPlainRead(command)) this.noteChange('unclear');
    if (!full) this.followShell(id, command);
    if (id === undefined || !command.includes(testCommand)) return;
    this.open.set(id, { full, exitHidden, startedAtMs: nowMs, shared, change: this.change });
    if (!full) return;
    this.change = 'none';
    this.lastFull = 'unknown';
    this.editedSinceFull = false;
  }

  private followShell(id: string | undefined, command: string): void {
    const { commits, changes } = shellEffectOf(command);
    if (commits && id !== undefined) this.committing.set(id, this.treeIsTested());
    if (changes) this.treeChanged();
  }

  private ended(suite: OpenSuite, result: ToolResult, backgrounded: boolean, nowMs: number): SuiteRunRecord {
    const outcome = backgrounded ? 'unknown' : outcomeOf(result, suite.exitHidden);
    const failing = outcome === 'failed' ? failingNames(result.text) : [];
    const passed = lastCount(result.text, PASSED_COUNT);
    const record: SuiteRunRecord = {
      full: suite.full, outcome, failing, runner: this.runner, shared: suite.shared,
      durationMs: backgrounded ? null : nowMs - suite.startedAtMs,
      tests: passed === undefined ? null : passed + (lastCount(result.text, FAILED_COUNT) ?? 0),
    };
    if (!suite.full) return record;
    this.lastFull = outcome;
    if (this.head !== undefined && this.treeIsTested()) this.tested.add(this.head);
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

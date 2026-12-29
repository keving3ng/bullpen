import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { errorMessage } from '../errors.js';
import { readResult } from '../read-result.js';
import type { ReadResult } from '../read-result.js';
import { cutCredentialShapes } from '../web/client-json.js';
import { failedTestFiles } from './culprit.js';
import { failedTests } from './refusal-report.js';
import { untrustedLines } from './untrusted-lines.js';

const CGROUP_MEMORY_EVENTS = '/sys/fs/cgroup/memory.events';
const OOM_KILLS = /^oom_kill (\d+)$/m;
const RUNNER_ENDED = /^run-tests: ended: (\{.*\})$/gm;
const OUTPUT_TAIL_CHARS = 4000;
const MAX_NAMED_FILES = 4;
const TEST_FILE = /^dist\/[\w./-]+\.test\.js$/;
const MAX_LISTED_FILES = 10;
const MAX_FILE_CHARS = 200;

const runnerEndSchema = z.object({
  code: z.number().nullable(),
  signal: z.string().regex(/^SIG[A-Z0-9]+$/).nullable(),
  silenceLimitSeconds: z.number().optional(),
  running: z.array(z.string()),
});

type RunnerEnd = z.infer<typeof runnerEndSchema>;

export interface TestRun {
  code: number;
  signal?: NodeJS.Signals | undefined;
  output: string;
  memoryKills?: ReadResult<number> | undefined;
  stopped: boolean;
}

export interface TestFailure {
  cause: 'memory' | 'silence' | 'stopped' | 'signal' | 'exit';
  exitCode: number;
  signal?: string | undefined;
  silenceLimitSeconds?: number | undefined;
  memoryKills?: number | undefined;
  memoryUnread?: string | undefined;
  runnerUnread?: string | undefined;
  running: string[];
  failedFiles: string[];
  failedTests: string[];
  outputTail: string;
}

async function countMemoryKills(read: (path: string) => Promise<string>): Promise<number> {
  const count = OOM_KILLS.exec(await read(CGROUP_MEMORY_EVENTS))?.[1];
  if (count === undefined) throw new Error(`${CGROUP_MEMORY_EVENTS} holds no oom_kill count`);
  return Number(count);
}

export function readMemoryKills(read: (path: string) => Promise<string> = (path) => readFile(path, 'utf8')): Promise<ReadResult<number>> {
  return readResult(() => countMemoryKills(read));
}

export function killsBetween(before: ReadResult<number>, after: ReadResult<number>): ReadResult<number> {
  if (!before.read) return before;
  if (!after.read) return after;
  return { read: true, value: after.value - before.value };
}

function memoryOf(kills: ReadResult<number> | undefined): { memoryKills?: number; memoryUnread?: string } {
  if (kills === undefined) return {};
  if (kills.read) return { memoryKills: kills.value };
  return { memoryUnread: errorMessage(kills.error) };
}

interface RunnerReport {
  report?: RunnerEnd;
  unread?: string;
}

function runnerEnd(output: string): RunnerReport {
  const line = [...output.matchAll(RUNNER_ENDED)].at(-1)?.[1];
  if (line === undefined) return { unread: 'the test runner wrote no closing line' };
  try {
    return { report: runnerEndSchema.parse(JSON.parse(line)) };
  } catch (error) {
    return { unread: `the test runner's closing line could not be read (${error instanceof Error ? error.name : 'unknown error'})` };
  }
}

function causeOf(run: TestRun, memoryKills: number, end: RunnerEnd | undefined, signal: string | undefined): TestFailure['cause'] {
  if (memoryKills > 0) return 'memory';
  if (end?.silenceLimitSeconds !== undefined) return 'silence';
  if (run.stopped) return 'stopped';
  return signal === undefined ? 'exit' : 'signal';
}

function listedFiles(files: readonly string[]): string[] {
  return files.filter((file) => file.length <= MAX_FILE_CHARS && TEST_FILE.test(file) && !file.split('/').includes('..')).slice(0, MAX_LISTED_FILES);
}

export function testFailureOf(run: TestRun, redact: (text: string) => string): TestFailure {
  const safe = cutCredentialShapes(redact(run.output));
  const { report: end, unread } = runnerEnd(safe);
  const memory = memoryOf(run.memoryKills);
  const prefixed = untrustedLines('test', safe);
  const signal = run.signal ?? end?.signal ?? undefined;
  return {
    cause: causeOf(run, memory.memoryKills ?? 0, end, signal),
    exitCode: run.code,
    signal,
    silenceLimitSeconds: end?.silenceLimitSeconds,
    ...memory,
    runnerUnread: unread,
    running: listedFiles(end?.running ?? []),
    failedFiles: listedFiles(failedTestFiles(prefixed)),
    failedTests: failedTests(prefixed),
    outputTail: safe.slice(-OUTPUT_TAIL_CHARS),
  };
}

function named(files: readonly string[]): string {
  const more = files.length - MAX_NAMED_FILES;
  return `${files.slice(0, MAX_NAMED_FILES).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

const CAUSE_WORDS: Record<TestFailure['cause'], (failure: TestFailure) => string> = {
  memory: (failure) => `the container ran out of memory while they ran, processes killed: ${String(failure.memoryKills)}`,
  silence: (failure) => `killed after ${String(failure.silenceLimitSeconds)}s with no output`,
  stopped: () => 'stopped by the release before they ended',
  signal: (failure) => `killed by ${String(failure.signal)}`,
  exit: (failure) => `exit code ${failure.exitCode}`,
};

export function testFailureSummary(failure: TestFailure): string {
  const running = failure.running.length === 0 ? '' : `; still running: ${named(failure.running)}`;
  const failed = failure.failedFiles.length === 0 ? '' : `; failed: ${named(failure.failedFiles)}`;
  return `${CAUSE_WORDS[failure.cause](failure)}${running}${failed}`;
}

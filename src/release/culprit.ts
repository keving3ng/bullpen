import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { abortAfter } from '../async.js';
import type { CoordUser } from '../config.js';
import { releaseTickets } from './plan.js';
import { runAsCoord } from './run-as.js';

const SEARCH_LIMIT_MS = 20 * 60_000;
const COMMAND_LIMIT_MS = 10 * 60_000;
const MAX_TEST_FILES = 10;
const FILES_DIGEST_CHARS = 24;
const FAILED_FILE = /^test\| +test at (dist\/[\w./-]+\.test\.js):\d+:\d+$/gm;
const SHA = /^[0-9a-f]{40}$/;
const TEST_RUNNER = ['node', '--disable-warning=ExperimentalWarning', '--test', '--test-timeout=30000'];
const COMPILE = ['node', 'scripts/compile.mjs'];
const INSTALL = ['npm', 'ci', '--no-audit', '--no-fund'];

export type Culprit =
  | { kind: 'flaky'; files: string[] }
  | { kind: 'found'; commit: string; tickets: string[]; files: string[] }
  | { kind: 'unknown'; why: string };

export interface CulpritInput {
  trustedDir: string;
  trustedEnv: Record<string, string>;
  testDir: string;
  testEnv: Record<string, string>;
  testUser: CoordUser | undefined;
  base: string;
  head: string;
  output: string;
  signal: AbortSignal;
  afterCommand: () => Promise<void>;
  run?: typeof runAsCoord;
}

export function failedTestFiles(output: string): string[] {
  const files = [...output.matchAll(FAILED_FILE)].map((match) => match[1] ?? '');
  return [...new Set(files)].filter((file) => !file.split('/').includes('..')).sort();
}

export function filesDigest(files: readonly string[]): string {
  return createHash('sha256').update(files.join('\n')).digest('hex').slice(0, FILES_DIGEST_CHARS);
}

class Unsettled extends Error {}

class Search {
  private installed: string;
  private readonly run: typeof runAsCoord;

  constructor(
    private readonly input: CulpritInput,
    private readonly files: readonly string[],
    private readonly signal: AbortSignal,
  ) {
    this.installed = input.head;
    this.run = input.run ?? runAsCoord;
  }

  private async command(args: readonly string[], dir: string, env: Record<string, string>, user: CoordUser | undefined): Promise<{ code: number; output: string }> {
    const result = await this.run({ args, cwd: dir, env, timeoutMs: COMMAND_LIMIT_MS }, user, this.signal);
    if (this.signal.aborted) throw new Unsettled('the search was stopped or ran out of time');
    return result;
  }

  private async history(args: readonly string[]): Promise<string> {
    const { trustedDir, trustedEnv } = this.input;
    const result = await this.command(['git', '--no-replace-objects', ...args], trustedDir, trustedEnv, undefined);
    if (result.code !== 0) throw new Unsettled('the history could not be read');
    return result.output;
  }

  private async asTestUser(args: readonly string[]): Promise<{ code: number; output: string }> {
    const { testDir, testEnv, testUser } = this.input;
    try {
      return await this.command(args, testDir, testEnv, testUser);
    } finally {
      await this.input.afterCommand();
    }
  }

  private async prepare(args: readonly string[], what: string): Promise<void> {
    const result = await this.asTestUser(args);
    if (result.code !== 0) throw new Unsettled(`${what} failed`);
  }

  async commits(): Promise<string[]> {
    const listed = await this.history(['rev-list', '--first-parent', '--reverse', `${this.input.base}..${this.input.head}`]);
    return listed.split('\n').filter((line) => SHA.test(line));
  }

  async tickets(commit: string): Promise<string[]> {
    const subjects = await this.history(['log', '--format=%s', `${commit}^1..${commit}`]);
    return releaseTickets(subjects.split('\n').reverse());
  }

  async passesAt(commit: string): Promise<boolean> {
    await this.prepare(['git', 'checkout', '--quiet', '--force', '--detach', commit], 'a checkout');
    const locks = await this.command(['git', 'diff', '--quiet', this.installed, commit, '--', 'package-lock.json'], this.input.trustedDir, this.input.trustedEnv, undefined);
    if (locks.code !== 0) await this.prepare(INSTALL, 'an install');
    this.installed = commit;
    return this.passesHere();
  }

  async passesHere(): Promise<boolean> {
    await this.prepare(COMPILE, 'a build');
    const present = this.files.filter((file) => existsSync(join(this.input.testDir, file)));
    if (present.length === 0) return true;
    return (await this.asTestUser([...TEST_RUNNER, ...present])).code === 0;
  }
}

async function firstFailing(search: Search, commits: readonly string[]): Promise<string | undefined> {
  let low = 0;
  let high = commits.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const commit = commits[middle];
    if (commit === undefined) return undefined;
    if (await search.passesAt(commit)) low = middle + 1;
    else high = middle;
  }
  return commits[low];
}

async function trace(search: Search, base: string, files: string[]): Promise<Culprit> {
  if (await search.passesHere()) return { kind: 'flaky', files };
  const commits = await search.commits();
  if (!(await search.passesAt(base))) return { kind: 'unknown', why: 'the tests also fail on the live version' };
  const commit = await firstFailing(search, commits);
  if (commit === undefined) return { kind: 'unknown', why: 'there is no commit to trace to' };
  const tickets = await search.tickets(commit);
  if (tickets.length === 0) return { kind: 'unknown', why: `commit ${commit.slice(0, 12)} names no ticket` };
  return { kind: 'found', commit, tickets, files };
}

export async function findCulprit(input: CulpritInput): Promise<Culprit> {
  const files = failedTestFiles(input.output);
  if (files.length === 0 || files.length > MAX_TEST_FILES) return { kind: 'unknown', why: `${files.length} test files failed` };
  const limit = abortAfter(SEARCH_LIMIT_MS);
  try {
    return await trace(new Search(input, files, AbortSignal.any([input.signal, limit.abort.signal])), input.base, files);
  } catch (error) {
    if (error instanceof Unsettled) return { kind: 'unknown', why: error.message };
    throw error;
  } finally {
    limit.cancel();
  }
}

import { join } from 'node:path';
import { reportSafely } from '../async.js';
import { KegError } from '../clients/keg.js';
import type { RepoToken } from '../clients/keg.js';
import { errorMessage } from '../errors.js';
import { outageOf } from '../outage-retry.js';
import type { OutageService } from '../outage-retry.js';
import type { CoordExec } from './coord-exec.js';

const TOKEN_FILE_NAME = 'github-token';
const BIN_DIR_NAME = 'bin';
const SHIM_NAME = 'gh';
const TOKEN_FILE_MODE = 0o600;
const SHIM_MODE = 0o700;
const REFRESH_EVERY_MS = 30 * 60_000;
const RETRY_AFTER_MS = 60_000;
const SETTLE_LIMIT_MS = 10_000;
const SERVER_ERROR_FROM = 500;
const UNREACHABLE_STATUS = 0;
const REFUSED_STATUSES: readonly number[] = [403, 404];
const ROOT_DIR = '/';

const WRITE_ATOMICALLY_SCRIPT = `
const { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const [path, mode] = process.argv.slice(1);
const next = path + '.next';
rmSync(next, { force: true });
writeFileSync(next, readFileSync(0), { flag: 'wx', mode: Number(mode) });
chmodSync(next, Number(mode));
renameSync(next, path);
`;

type NextRefresh = { kind: 'wait'; delayMs: number } | { kind: 'stop' };

export interface RunTokenSpec {
  project: string;
  runDir: string;
  inheritedPath: string;
  exec: CoordExec;
  mint: () => Promise<RepoToken>;
  now: () => Date;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  onRefreshFailure: (message: string) => void;
}

export interface RunToken {
  credentialHelper: string;
  binDir: string;
  start(): Promise<void>;
  end(): void;
  settled(): Promise<boolean>;
}

export class RunTokenError extends Error {
  readonly outage: OutageService | undefined;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RunTokenError';
    this.outage = transientOutageOf(options?.cause);
  }
}

function transientOutageOf(cause: unknown): OutageService | undefined {
  if (cause === undefined) return undefined;
  if (!(cause instanceof KegError)) return outageOf(errorMessage(cause));
  return cause.status === UNREACHABLE_STATUS || cause.status >= SERVER_ERROR_FROM ? 'Manta' : undefined;
}

function isRefusal(error: unknown): boolean {
  const cause = error instanceof RunTokenError ? error.cause : error;
  return cause instanceof KegError && REFUSED_STATUSES.includes(cause.status);
}

function causeOf(error: unknown): string {
  if (!(error instanceof KegError)) return errorMessage(error);
  return `${error.message} (HTTP ${error.status}${error.code === undefined ? '' : `, ${error.code}`})`;
}

async function mintOrExplain(spec: RunTokenSpec): Promise<RepoToken> {
  try {
    return await spec.mint();
  } catch (error) {
    throw new RunTokenError(`could not get a one-hour repository token for ${spec.project} from Manta: ${causeOf(error)}`, { cause: error });
  }
}

function shellQuoted(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function ghShim(tokenFile: string, inheritedPath: string): string {
  return [
    '#!/bin/sh',
    `GH_TOKEN=$(cat ${shellQuoted(tokenFile)}) || exit 1`,
    'export GH_TOKEN',
    `gh=$(PATH=${shellQuoted(inheritedPath)} command -v gh) || { echo 'gh is not installed' >&2; exit 127; }`,
    'exec "$gh" "$@"',
    '',
  ].join('\n');
}

async function runAsRunUser(exec: CoordExec, args: string[], what: string, input?: string): Promise<void> {
  const done = await exec(args, ROOT_DIR, input);
  if (done.code !== 0) throw new Error(`could not ${what} as the run's user: ${done.spawnError ?? done.stderr.trim()}`);
}

function writeAsRunUser(exec: CoordExec, path: string, content: string, mode: number): Promise<void> {
  return runAsRunUser(exec, [process.execPath, '-e', WRITE_ATOMICALLY_SCRIPT, path, String(mode)], `write ${path}`, content);
}

function delayBeforeRefresh(expiresAt: Date, now: Date): number {
  const untilDue = expiresAt.getTime() - now.getTime() - REFRESH_EVERY_MS;
  return Math.min(REFRESH_EVERY_MS, Math.max(RETRY_AFTER_MS, untilDue));
}

export async function mintRunToken(spec: RunTokenSpec): Promise<RunToken> {
  const first = await mintOrExplain(spec);
  const tokenFile = join(spec.runDir, TOKEN_FILE_NAME);
  const binDir = join(spec.runDir, BIN_DIR_NAME);
  const ended = new AbortController();
  let refreshing: Promise<void> = Promise.resolve();

  function report(message: string): void {
    reportSafely(() => spec.onRefreshFailure(message), message);
  }

  async function refreshOnce(): Promise<NextRefresh> {
    try {
      const next = await mintOrExplain(spec);
      if (ended.signal.aborted) return { kind: 'stop' };
      await writeAsRunUser(spec.exec, tokenFile, next.token, TOKEN_FILE_MODE);
      return { kind: 'wait', delayMs: delayBeforeRefresh(next.expiresAt, spec.now()) };
    } catch (error) {
      const refused = isRefusal(error);
      report(`GitHub token refresh ${refused ? 'refused, not retrying' : 'failed, retrying'}: ${errorMessage(error)}`);
      return refused ? { kind: 'stop' } : { kind: 'wait', delayMs: RETRY_AFTER_MS };
    }
  }

  async function refresh(next: NextRefresh): Promise<void> {
    if (next.kind === 'stop' || ended.signal.aborted) return;
    await spec.sleep(next.delayMs, ended.signal);
    if (ended.signal.aborted) return;
    await refresh(await refreshOnce());
  }

  return {
    credentialHelper: `!f(){ token=$(cat ${shellQuoted(tokenFile)}) || exit 1; echo username=x-access-token; echo "password=$token"; }; f`,
    binDir,
    start: async () => {
      await writeAsRunUser(spec.exec, tokenFile, first.token, TOKEN_FILE_MODE);
      await runAsRunUser(spec.exec, ['mkdir', '-m', '700', '--', binDir], `make ${binDir}`);
      await writeAsRunUser(spec.exec, join(binDir, SHIM_NAME), ghShim(tokenFile, spec.inheritedPath), SHIM_MODE);
      refreshing = refresh({ kind: 'wait', delayMs: delayBeforeRefresh(first.expiresAt, spec.now()) })
        .catch((error: unknown) => report(`GitHub token refresh stopped: ${errorMessage(error)}`));
    },
    end: () => ended.abort(),
    settled: async () => {
      const waited = new AbortController();
      try {
        return await Promise.race([refreshing.then(() => true), spec.sleep(SETTLE_LIMIT_MS, waited.signal).then(() => false)]);
      } finally {
        waited.abort();
      }
    },
  };
}

import { join } from 'node:path';
import { KegError } from '../clients/keg.js';
import type { RepoToken } from '../clients/keg.js';
import { errorMessage } from '../errors.js';
import type { CoordExec } from './coord-exec.js';

const TOKEN_FILE_NAME = 'github-token';
const BIN_DIR_NAME = 'bin';
const SHIM_NAME = 'gh';
const TOKEN_FILE_MODE = 0o600;
const SHIM_MODE = 0o700;
const REFRESH_EVERY_MS = 30 * 60_000;
const RETRY_AFTER_MS = 60_000;
const ROOT_DIR = '/';

const WRITE_ATOMICALLY_SCRIPT = `
const { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { dirname } = require('node:path');
const [path, mode] = process.argv.slice(1);
const next = path + '.next';
mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
rmSync(next, { force: true });
writeFileSync(next, readFileSync(0), { flag: 'wx', mode: Number(mode) });
chmodSync(next, Number(mode));
renameSync(next, path);
`;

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
  stop(): Promise<void>;
}

export class RunTokenError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RunTokenError';
  }
}

function causeOf(error: unknown): string {
  if (!(error instanceof KegError)) return errorMessage(error);
  return `${error.message} (HTTP ${error.status}${error.code === undefined ? '' : `, ${error.code}`})`;
}

async function mintOrExplain(spec: RunTokenSpec): Promise<RepoToken> {
  try {
    return await spec.mint();
  } catch (error) {
    throw new RunTokenError(`could not get a one-hour GitHub token for ${spec.project} from Manta: ${causeOf(error)}`, { cause: error });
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

async function writeAsRunUser(exec: CoordExec, path: string, content: string, mode: number): Promise<void> {
  const written = await exec([process.execPath, '-e', WRITE_ATOMICALLY_SCRIPT, path, String(mode)], ROOT_DIR, content);
  if (written.code !== 0) throw new Error(`could not write ${path} as the run's user: ${written.spawnError ?? written.stderr.trim()}`);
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

  async function refreshedDelay(): Promise<number> {
    try {
      const next = await mintOrExplain(spec);
      await writeAsRunUser(spec.exec, tokenFile, next.token, TOKEN_FILE_MODE);
      return delayBeforeRefresh(next.expiresAt, spec.now());
    } catch (error) {
      spec.onRefreshFailure(`GitHub token refresh failed, retrying: ${errorMessage(error)}`);
      return RETRY_AFTER_MS;
    }
  }

  async function refreshAfter(delayMs: number): Promise<void> {
    await spec.sleep(delayMs, ended.signal);
    if (ended.signal.aborted) return;
    await refreshAfter(await refreshedDelay());
  }

  return {
    credentialHelper: `!f(){ token=$(cat ${shellQuoted(tokenFile)}) || exit 1; echo username=x-access-token; echo "password=$token"; }; f`,
    binDir,
    start: async () => {
      await writeAsRunUser(spec.exec, tokenFile, first.token, TOKEN_FILE_MODE);
      await writeAsRunUser(spec.exec, join(binDir, SHIM_NAME), ghShim(tokenFile, spec.inheritedPath), SHIM_MODE);
      refreshing = refreshAfter(delayBeforeRefresh(first.expiresAt, spec.now()));
    },
    stop: async () => {
      ended.abort();
      await refreshing;
    },
  };
}

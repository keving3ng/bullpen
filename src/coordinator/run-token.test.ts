import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { KegError } from '../clients/keg.js';
import { createCoordExec } from './coord-exec.js';
import type { CoordExec } from './coord-exec.js';
import { mintRunToken } from './run-token.js';
import type { RunTokenSpec } from './run-token.js';

const START = Date.parse('2026-12-01T12:00:00Z');
const HOUR_MS = 3_600_000;

interface Wait {
  ms: number;
  wake: () => void;
}

function clockedSleeper(): {
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  nextWait: () => Promise<Wait>;
} {
  const waits: Wait[] = [];
  const takers: ((wait: Wait) => void)[] = [];
  return {
    sleep: (ms, signal) =>
      new Promise((wake) => {
        signal.addEventListener('abort', () => wake(), { once: true });
        const wait = { ms, wake };
        const taker = takers.shift();
        if (taker === undefined) waits.push(wait);
        else taker(wait);
      }),
    nextWait: () =>
      new Promise((resolve) => {
        const wait = waits.shift();
        if (wait === undefined) takers.push(resolve);
        else resolve(wait);
      }),
  };
}

test('BULLPEN-806: once the first token has expired, git reads the refreshed one from the same helper', async () => {
  let nowMs = START;
  let mints = 0;
  const sleeper = clockedSleeper();
  const failures: string[] = [];
  const runToken = await mintRunToken({
    project: 'overpour',
    runDir: mkdtempSync(join(tmpdir(), "bullpen run token 'quoted'-")),
    inheritedPath: process.env['PATH'] ?? '',
    exec: createCoordExec(undefined),
    mint: async () => ({
      token: `token-${(mints += 1)}`,
      expiresAt: new Date(nowMs + HOUR_MS),
    }),
    now: () => new Date(nowMs),
    sleep: sleeper.sleep,
    onRefreshFailure: (message) => failures.push(message),
  });
  const password = (): string => {
    const filled = execFileSync(
      'git',
      [
        '-c',
        'credential.helper=',
        '-c',
        `credential.helper=${runToken.credentialHelper}`,
        'credential',
        'fill',
      ],
      { input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8' },
    );
    return /^password=(.*)$/m.exec(filled)?.[1] ?? '';
  };
  await runToken.start();
  const first = await sleeper.nextWait();
  assert.equal(first.ms, HOUR_MS / 2);
  assert.equal(password(), 'token-1');
  nowMs = START + HOUR_MS + 1;
  first.wake();
  await sleeper.nextWait();
  assert.equal(password(), 'token-2');
  runToken.end();
  assert.equal(await runToken.settled(), true);
  assert.deepEqual([mints, failures], [2, []]);
});

async function startedRunToken(overrides: Partial<RunTokenSpec>): Promise<{ runDir: string; runToken: Awaited<ReturnType<typeof mintRunToken>>; nextWait: () => Promise<Wait>; failures: string[] }> {
  const sleeper = clockedSleeper();
  const failures: string[] = [];
  const runDir = mkdtempSync(join(tmpdir(), 'bullpen-run-token-'));
  const runToken = await mintRunToken({
    project: 'overpour',
    runDir,
    inheritedPath: process.env['PATH'] ?? '',
    exec: createCoordExec(undefined),
    mint: async () => ({ token: 'token-1', expiresAt: new Date(START + HOUR_MS) }),
    now: () => new Date(START),
    sleep: sleeper.sleep,
    onRefreshFailure: (message) => failures.push(message),
    ...overrides,
  });
  await runToken.start();
  return { runDir, runToken, nextWait: sleeper.nextWait, failures };
}

function mintFailingAfterFirst(error: Error): RunTokenSpec['mint'] {
  let mints = 0;
  return async () => {
    mints += 1;
    if (mints > 1) throw error;
    return { token: 'token-1', expiresAt: new Date(START + HOUR_MS) };
  };
}

test('BULLPEN-806: a refusal (403 or 404) is reported once and ends refreshing', { timeout: 10_000 }, async () => {
  for (const status of [403, 404]) {
    const { runToken, nextWait, failures } = await startedRunToken({ mint: mintFailingAfterFirst(new KegError('not allowed', status)) });
    (await nextWait()).wake();
    assert.equal(await runToken.settled(), true, String(status));
    assert.equal(failures.length, 1, String(status));
    assert.match(failures[0] ?? '', /refused, not retrying/, String(status));
  }
});

test('BULLPEN-806: a failure report that throws does not stop the retries or reject', async () => {
  const { runToken, nextWait } = await startedRunToken({
    mint: mintFailingAfterFirst(new KegError('manta is down', 503)),
    onRefreshFailure: () => { throw new Error('disk full'); },
  });
  (await nextWait()).wake();
  assert.equal((await nextWait()).ms, 60_000);
  runToken.end();
  assert.equal(await runToken.settled(), true);
});

test('BULLPEN-806: a write that lands after the run dir is removed does not bring it back', async () => {
  let release = (): void => undefined;
  let held = (): void => undefined;
  const writeHeld = new Promise<void>((resolve) => { held = resolve; });
  const writeReleased = new Promise<void>((resolve) => { release = resolve; });
  let tokenWrites = 0;
  const exec: CoordExec = async (args, cwd, input) => {
    if (args.some((arg) => arg.endsWith('/github-token')) && (tokenWrites += 1) > 1) {
      held();
      await writeReleased;
    }
    return createCoordExec(undefined)(args, cwd, input);
  };
  const { runDir, runToken, nextWait, failures } = await startedRunToken({ exec });
  assert.equal(readFileSync(join(runDir, 'github-token'), 'utf8'), 'token-1');
  (await nextWait()).wake();
  await writeHeld;
  runToken.end();
  rmSync(runDir, { recursive: true });
  release();
  assert.equal(await runToken.settled(), true);
  assert.equal(existsSync(runDir), false);
  assert.equal(failures.length, 1);
});

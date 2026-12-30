import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCoordExec } from './coord-exec.js';
import { mintRunToken } from './run-token.js';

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
  await runToken.stop();
  assert.deepEqual([mints, failures], [2, []]);
});

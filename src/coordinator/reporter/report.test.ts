import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentRecord } from './contract.js';
import { report } from './report.js';
import { Spool } from './spool.js';

test('BULLPEN-527: the exit record is sent even when the files cannot be collected', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spoolPath = join(dir, 'spool');
  const sent: AgentRecord[] = [];
  await report({
    child: spawn(process.execPath, ['-e', 'process.exitCode = 4'], { stdio: ['ignore', 'pipe', 'pipe'], detached: true }),
    spool: new Spool(spoolPath),
    spoolPath,
    runId: 'run-1',
    send: async (batch) => {
      sent.push(...batch.records);
      return { contractVersion: 1, ackedThrough: batch.records.at(-1)?.seq ?? 0 };
    },
    log: () => undefined,
    redact: (text) => text,
    collect: async () => {
      throw new Error('no kill');
    },
  });
  const [exit] = sent;
  assert.ok(exit?.kind === 'exit');
  assert.equal(exit.code, 4);
  assert.match(exit.files?.problems?.[0] ?? '', /no kill/);
});

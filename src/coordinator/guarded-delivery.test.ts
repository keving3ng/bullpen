import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectConfig } from '../config.js';
import { Redactor } from '../store/redact.js';
import { pushGuarded } from './guarded-delivery.js';
import type { GuardedDeliveryHost, GuardedRun } from './guarded-delivery.js';

const SHA = 'e'.repeat(40);

test('BULLPEN-708: once a push may have landed, a later retry failure never frees the run to be stopped', async () => {
  const cases: [name: string, landedChecks: boolean[], freed: number][] = [
    ['unknown, then rejected', [false, true], 0],
    ['rejected twice', [true, true], 2],
  ];
  for (const [name, checks, freed] of cases) {
    const dir = mkdtempSync(join(tmpdir(), 'bullpen-guarded-delivery-'));
    let released = 0;
    const answers = [...checks];
    const host: GuardedDeliveryHost = {
      redactor: new Redactor(),
      push: async (input) => {
        input.beforePush?.({ commit: SHA, base: SHA, count: 1 });
        return { kind: 'failed', message: 'git push to refs/heads/main failed (exit 1)' };
      },
      trustedGit: async () => ({ code: 0, stdout: '', stderr: '' }),
      opener: undefined,
      githubToken: async () => 'token',
      gitIdentity: { name: 'Bullpen', email: 'bullpen@example.test' },
      reviewRunner: async () => { throw new Error('not reviewed here'); },
      branchToken: async () => 'token',
      lastSidePush: () => undefined,
      checkParentDir: () => dir,
      withRepoLock: (_repoDir, operation) => operation(),
    };
    const run: GuardedRun = {
      runId: 'run-1', ticketId: 'POUR-7', project: { name: 'overpour', repo: 'https://github.com/keving3ng/overpour.git' } as ProjectConfig, ticket: undefined,
      recordedTicket: async () => { throw new Error('not read here'); },
      worktreeDir: dir, runDir: dir, repoDir: dir, heldBranch: 'held', returnedBundle: join(dir, 'returned.bundle'),
      coordGit: async () => ({ code: 0, stdout: '', stderr: '' }),
      record: () => undefined,
      confirmClaim: async () => 'held',
      beforePush: () => undefined,
      afterFailedPush: { didNotLand: async () => answers.shift() ?? false, nothingLanded: () => { released += 1; } },
    };
    const decision = await pushGuarded(host, run, { kind: 'done', result: { status: 'done', summary: 'shipped', evidence: {} } });
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual([decision.kind, answers.length, released], ['blocked', 0, freed], name);
  }
});

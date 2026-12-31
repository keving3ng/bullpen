import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProjectConfig } from '../../config.js';
import { HIGH_RISK_PATHS, riskCategories } from '../../selfdeploy/risk.js';
import { deniedMatches } from '../denied-paths.js';
import { openDatabase } from '../../store/db.js';
import { writeLiveOverride } from '../../store/live-overrides.js';
import { beckwithNamesOf, beckwithProjectOf } from './beckwith-projects.js';
import { BeckwithPlacement } from './beckwith.js';
import type { RemoteRuntime } from './remote-attempt.js';

test('BULLPEN-688: bullpen and workbench join beckwith only once beckwith has a project', () => {
  assert.deepEqual(beckwithNamesOf([]), []);
  assert.deepEqual(beckwithNamesOf(['gauntlet', 'bullpen']), ['gauntlet', 'bullpen', 'workbench']);
});

test('BULLPEN-688: a beckwith run on bullpen may not edit what guards beckwith', () => {
  const guarded = ['src/coordinator/guarded-push.ts', 'src/coordinator/returned-review.ts', 'src/selfdeploy/reviewer.ts', 'src/release/job.ts',
    'src/app.ts', 'src/config.ts', 'src/models.ts', 'src/model-roles.ts', 'src/untrusted.ts', 'src/coordinator/supervisor.ts', 'scripts/run-tests.mjs',
    'src/main.ts', 'src/isolation.ts', 'src/coordinator/git.ts', 'src/coordinator/env.ts', 'src/coordinator/dispatch-eligibility.ts', 'src/coordinator/reporter/intake.ts', 'src/coordinator/reporter/intake-listener.ts', 'src/coordinator/reporter/files.ts', 'src/store/redact.ts',
    'src/usage/live-limits.ts', 'src/live-override-command.ts', 'src/store/live-overrides.ts', 'src/owner-router.ts', 'src/telegram.ts'];
  const deniedFor = (name: string): string[] => deniedMatches(guarded, beckwithProjectOf({ name } as ProjectConfig).deniedPaths ?? []);
  assert.deepEqual(deniedFor('bullpen'), guarded);
  assert.deepEqual(deniedFor('workbench'), []);
});

test('BULLPEN-771: a beckwith run on bullpen may not edit any path the release risk list names', () => {
  const named = ['src/trusted-start.ts', 'src/creator-auth.ts', 'src/ticket-starts.ts', 'src/directives.ts', 'src/secrets.ts', 'src/rotation/github.ts',
    'src/workbench-token.ts', 'src/clients/keg.ts', 'src/scheduler/auto-dispatch.ts', 'src/dispatch-authority.ts', 'src/coordinator/denied-paths.ts',
    'src/coordinator/side-branch.ts', 'src/coordinator/workflow-triggers.ts'];
  const listed = HIGH_RISK_PATHS.map((path) => (path.endsWith('/') ? `${path}nested/file.ts` : path));
  const highRisk = [...new Set([...named, ...listed])];
  const diff = highRisk.map((path) => `diff --git a/${path} b/${path}\n`).join('');
  assert.deepEqual(new Set(riskCategories(diff).flatMap(({ paths }) => paths)), new Set(highRisk));
  assert.deepEqual(deniedMatches(highRisk, beckwithProjectOf({ name: 'bullpen' } as ProjectConfig).deniedPaths ?? []), highRisk);
});

test('BULLPEN-688: a bullpen or workbench coding ticket goes to beckwith for Bullpen to push, despite its deploy', () => {
  const db = openDatabase(':memory:');
  const now = new Date('2026-12-28T12:00:00Z');
  writeLiveOverride(db, 'sprint', { value: 1, setBy: 'test', setAt: now });
  const runtime = { intake: { readyPollAt: () => now.getTime() } } as unknown as RemoteRuntime;
  const placement = new BeckwithPlacement({ db, projects: beckwithNamesOf(['gauntlet']), guardedReady: true, runtime, readSecret: async () => undefined, now: () => now });
  const targetOf = (name: string): unknown => placement.targetFor({ name, deploy: { kind: 'keg' } } as ProjectConfig, 'planned');
  assert.deepEqual([targetOf('bullpen'), targetOf('workbench'), targetOf('gauntlet')], [{ bullpenPushes: true }, { bullpenPushes: true }, undefined]);
});

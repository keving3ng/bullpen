import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProjectConfig } from '../../config.js';
import { HIGH_RISK_PATHS, riskCategories } from '../../selfdeploy/risk.js';
import { isProtectedProject } from '../../dispatch-authority.js';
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
  const deniedFor = (name: string): string[] => deniedMatches(guarded, beckwithProjectOf({ name, workbenchProject: name, deploy: { kind: 'keg', kegService: name, deployCommand: [] } } as unknown as ProjectConfig).deniedPaths ?? []);
  assert.deepEqual(deniedFor('bullpen'), guarded);
  assert.deepEqual(deniedFor('workbench'), []);
  const aliased = beckwithProjectOf({ name: 'renamed', workbenchProject: 'bullpen', deploy: { kind: 'none' } } as ProjectConfig);
  assert.deepEqual(deniedMatches(guarded, aliased.deniedPaths ?? []), guarded);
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

test('BULLPEN-688: a bullpen or workbench coding ticket goes to beckwith for Bullpen to push, despite its deploy', async () => {
  const db = openDatabase(':memory:');
  const now = new Date('2026-12-28T12:00:00Z');
  writeLiveOverride(db, 'sprint', { value: 1, setBy: 'test', setAt: now });
  const runtime = { intake: { readyPollAt: () => now.getTime() } } as unknown as RemoteRuntime;
  const placement = new BeckwithPlacement({
    db, projects: beckwithNamesOf(['keg-config']), guardedReady: true, runtime, now: () => now,
    readSecret: async (name) => `${name} value`, isBarred: () => false, isProtected: () => false, readsRepo: async () => true, warn: () => undefined,
  });
  const targetOf = async (name: string): Promise<unknown> => {
    const project = { name, repo: name, deploy: { kind: 'keg' } } as ProjectConfig;
    await placement.checkAccess(project);
    return placement.targetFor(project, 'planned');
  };
  assert.deepEqual([await targetOf('bullpen'), await targetOf('workbench'), await targetOf('keg-config')], [{ bullpenPushes: true }, { bullpenPushes: true }, undefined]);
});

test('BULLPEN-838: no coding goes to beckwith where its commits reach the Jonas server, agent instructions or a protected Keg service', async () => {
  const db = openDatabase(':memory:');
  const now = new Date('2026-12-28T12:00:00Z');
  writeLiveOverride(db, 'sprint', { value: 1, setBy: 'test', setAt: now });
  const cases: Array<[string, string, ProjectConfig['deploy']['kind'], boolean]> = [
    ['site', 'site', 'push', true],
    ['jem', 'jem', 'keg', true],
    ['shared', 'infra', 'none', false],
    ['rules', 'agentconfig', 'push', false],
    ['keg-config', 'keg-config', 'none', false],
    ['kegclaude', 'kegclaude', 'keg', false],
    ['kegclaude', 'kegclaude', 'push', false],
    ['renamed', 'bullpen', 'none', false],
    ['gauntlet', 'gauntlet', 'push', false],
    ['gauntlet', 'merge-gate', 'none', false],
    ['merge-gate', 'gauntlet', 'none', false],
  ];
  const placement = new BeckwithPlacement({
    db, projects: cases.map(([name]) => name), guardedReady: true, now: () => now,
    runtime: { intake: { readyPollAt: () => now.getTime() } } as unknown as RemoteRuntime,
    readSecret: async (name) => `${name} value`, isBarred: () => false, isProtected: isProtectedProject, readsRepo: async () => true, warn: () => undefined,
  });
  for (const [name, workbenchProject, kind, codes] of cases) {
    const project = { name, repo: name, workbenchProject, deploy: { kind, kegService: name, deployCommand: [] } } as unknown as ProjectConfig;
    await placement.checkAccess(project);
    assert.deepEqual(placement.targetFor(project, 'planned'), codes ? { bullpenPushes: true } : undefined, name);
    assert.deepEqual(placement.targetFor(project, 'research'), { bullpenPushes: false }, name);
  }
});

test('BULLPEN-838: an unreadable repository is checked again after 5 minutes and warned about once until it reads again', async () => {
  const db = openDatabase(':memory:');
  let now = new Date('2026-12-28T12:00:00Z');
  writeLiveOverride(db, 'sprint', { value: 1, setBy: 'test', setAt: now });
  const answers = [false, false, true, false];
  const warned: number[] = [];
  let checked = 0;
  const placement = new BeckwithPlacement({
    db, projects: ['site'], guardedReady: true, now: () => now,
    runtime: { intake: { readyPollAt: () => now.getTime() } } as unknown as RemoteRuntime,
    readSecret: async (name) => `${name} value`, isBarred: () => false, isProtected: () => false,
    readsRepo: async () => answers[checked++] === true, warn: () => warned.push(checked),
  });
  const project = { name: 'site', repo: 'site', workbenchProject: 'site', deploy: { kind: 'none' } } as ProjectConfig;
  const offered: boolean[] = [];
  for (const _answer of answers) {
    await placement.checkAccess(project);
    await placement.checkAccess(project);
    offered.push(placement.targetFor(project, 'research') !== undefined);
    now = new Date(now.getTime() + 6 * 60_000);
  }
  assert.deepEqual([checked, offered, warned], [4, [false, false, true, false], [1, 4]]);
});

test('BULLPEN-838: beckwith commits to a Keg service may not change what its deploy on jonas runs', () => {
  const run = ['web/scripts/a.js', 'x/deploy/b.yml', 'Makefile', 'api/Makefile', 'GNUmakefile', 'api/makefile', 'build.mk', 'justfile', 'a/Justfile', 'taskfile.dist.yml', 'Taskfile.yml', 'web/app/deep.py', 'release.sh', 'bin/ship', 'a/tools/t.py', 'ops/o.py', 'ship.py', 'infra_tool/push.py', 'cfg/prod.toml'];
  const project = { name: 'site', workbenchProject: 'site', deploy: { kind: 'keg', kegService: 'site', deployCommand: ['sh', '-c', './ship.py --config=cfg/prod.toml && python infra_tool/push.py && cd ./web/ && make'] } } as ProjectConfig;
  assert.deepEqual(deniedMatches([...run, 'src/app.py'], beckwithProjectOf(project).deniedPaths ?? []), run);
});

test('BULLPEN-838: a repository check that does not answer leaves the run on jonas', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = openDatabase(':memory:');
  const now = new Date('2026-12-28T12:00:00Z');
  writeLiveOverride(db, 'sprint', { value: 1, setBy: 'test', setAt: now });
  const warned: string[] = [];
  let asked = (): void => undefined;
  const reached = new Promise<void>((resolve) => { asked = resolve; });
  const placement = new BeckwithPlacement({
    db, projects: ['site'], guardedReady: true, now: () => now,
    runtime: { intake: { readyPollAt: () => now.getTime() } } as unknown as RemoteRuntime,
    readSecret: async (name) => `${name} value`, isBarred: () => false, isProtected: () => false,
    readsRepo: () => { asked(); return new Promise<boolean>(() => undefined); }, warn: (_project, message) => warned.push(message),
  });
  const project = { name: 'site', repo: 'site', workbenchProject: 'site', deploy: { kind: 'none' } } as ProjectConfig;
  const checking = placement.checkAccess(project);
  await reached;
  t.mock.timers.tick(10_000);
  await checking;
  assert.equal(placement.targetFor(project, 'research'), undefined);
  assert.match(warned.join(), /git ls-remote/);
});

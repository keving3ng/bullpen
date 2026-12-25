import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { BRIEF_WINDOW_MS, dependencyHealth, dependencyLines } from './health.js';
import { dependencyProbes, sampleDependencies } from './monitor.js';
import type { ProbeSources } from './monitor.js';
import { DEPENDENCIES, recordSample } from './samples.js';
import type { Dependency } from './samples.js';

const MINUTE = 60_000;
const NOW = Date.parse('2026-12-24T17:00:00Z');
const TZ = 'America/Toronto';
const SECRET = 'hvs.super-secret';

function seed(db: DatabaseSync, dependency: Dependency, isUp: (minutesAgo: number) => boolean | undefined): void {
  for (let ago = 24 * 60; ago >= 0; ago -= 2) {
    const ok = isUp(ago);
    if (ok !== undefined) recordSample(db, dependency, NOW - ago * MINUTE, { ok, latencyMs: ok ? 40 : 9_000 });
  }
}

function seedAll(db: DatabaseSync, down: Partial<Record<Dependency, (minutesAgo: number) => boolean | undefined>>): void {
  for (const dependency of DEPENDENCIES) seed(db, dependency, down[dependency] ?? (() => true));
}

const downBetween = (from: number, to: number) => (ago: number): boolean => ago > from || ago <= to;

function endedRun(db: DatabaseSync, id: string, startedAgo: number, endedAgo: number, outcome: string, reason: string | null): void {
  db.prepare("INSERT INTO runs (id, project, ticket, directive, status, started_at, ended_at, outcome, reason) VALUES (?, 'p', ?, 0, ?, ?, ?, ?, ?)")
    .run(id, id, outcome, new Date(NOW - startedAgo * MINUTE).toISOString(), new Date(NOW - endedAgo * MINUTE).toISOString(), outcome, reason);
}

function lineFor(lines: readonly string[], dependency: string): string {
  return lines.find((line) => line.startsWith(`- ${dependency}:`)) ?? '';
}

test('BULLPEN-268: missing observations read as unknown, never as healthy or down', () => {
  const db = openDatabase(':memory:');
  seed(db, 'Workbench', () => true);
  seed(db, 'Keg', (ago) => (ago >= 60 ? true : undefined));
  seed(db, 'GitHub', (ago) => (ago > 300 || ago <= 120 ? true : undefined));
  seed(db, 'Claude', (ago) => (ago >= 60 ? ago > 64 : undefined));
  seed(db, 'host disk', (ago) => ago !== 0);
  const health = dependencyHealth(db, new Date(NOW), BRIEF_WINDOW_MS);
  const lines = dependencyLines(health, TZ);
  assert.deepEqual(Object.fromEntries(health.dependencies.map((each) => [each.dependency, each.state])), {
    Workbench: 'healthy', vault: 'unknown', Keg: 'unknown', GitHub: 'healthy', Claude: 'unknown', 'host memory': 'unknown', 'host disk': 'unknown',
  });
  assert.equal(lineFor(lines, 'Workbench'), '- Workbench: healthy now; answered 100% of 721 checks; usually 40 ms, slowest 40 ms.');
  assert.equal(lineFor(lines, 'vault'), '- vault: unknown, no checks recorded.');
  assert.match(lineFor(lines, 'Keg'), /unknown now; .*no data for 60 min/);
  assert.match(lineFor(lines, 'GitHub'), /healthy now; .*no data for 3 h/);
  assert.equal(lines.filter((line) => line.startsWith('- Trouble')).length, 1);
  assert.match(lines.at(-1) ?? '', /Claude, recovery not seen\./);
});

test('BULLPEN-268: dependencies that fail together are one shared outage with its recovery and the runs it hit', () => {
  const db = openDatabase(':memory:');
  seedAll(db, { Workbench: downBetween(180, 160), Keg: downBetween(178, 150), GitHub: downBetween(60, 50) });
  endedRun(db, 'hit', 200, 170, 'blocked', `workbench unreachable: GET /api/tasks: ${SECRET}`);
  endedRun(db, 'own-fault', 200, 170, 'blocked', 'the tests failed');
  endedRun(db, 'fine', 200, 165, 'done', null);
  endedRun(db, 'other-service', 190, 165, 'blocked', 'github: could not resolve host');
  endedRun(db, 'earlier', 400, 300, 'blocked', 'workbench unreachable: GET /api/tasks');
  const health = dependencyHealth(db, new Date(NOW), BRIEF_WINDOW_MS);
  assert.deepEqual(health.incidents.map((incident) => incident.outages.map((outage) => outage.dependency)), [['Workbench', 'Keg'], ['GitHub']]);
  const lines = dependencyLines(health, TZ);
  assert.deepEqual(lines.slice(-2), [
    '- Trouble from Thu 11:00: GitHub, back after 10 min. 0 runs were open, 0 failed on it.',
    '- Trouble from Thu 09:00: shared outage, probably one cause: Workbench (back after 20 min), Keg (back after 28 min). 4 runs were open, 1 failed on it.',
  ]);
  assert.match(lineFor(lines, 'Workbench'), /answered 98\.6% of 721 checks \(10 failed\).*; 2 runs failed on it\.$/);
  assert.doesNotMatch(lines.join('\n'), new RegExp(`${SECRET}|/api/`));
});

test('BULLPEN-268: unrelated failures stay apart, one failed check is no outage, and a start nobody saw is not correlated', () => {
  const cases: Array<[string, Partial<Record<Dependency, (ago: number) => boolean | undefined>>, string[]]> = [
    ['hours apart', { vault: downBetween(300, 290), 'host memory': downBetween(100, 90) }, ['vault', 'host memory']],
    ['overlapping but started apart', { vault: downBetween(300, 200), GitHub: downBetween(280, 270) }, ['vault', 'GitHub']],
    ['single failed checks', { vault: (ago) => ago !== 100, GitHub: (ago) => ago !== 100 }, []],
    ['first seen after a gap', { vault: (ago) => (ago > 200 ? true : ago > 100 ? undefined : ago <= 90), Keg: (ago) => (ago > 200 ? true : ago > 100 ? undefined : ago <= 90) }, ['vault', 'Keg']],
    ['still down', { Claude: (ago) => ago > 20 }, ['Claude']],
  ];
  for (const [label, down, expected] of cases) {
    const db = openDatabase(':memory:');
    seedAll(db, down);
    const health = dependencyHealth(db, new Date(NOW), BRIEF_WINDOW_MS);
    assert.deepEqual(health.incidents.map((incident) => incident.outages.map((outage) => outage.dependency).join('+')), expected, label);
    if (label === 'still down') assert.match(dependencyLines(health, TZ).join('\n'), /- Claude: down now;[^]*Claude, still down\./, label);
  }
});

test('BULLPEN-268: a check round records answers, failures and host pressure, and leaves out what it could not observe', async () => {
  const db = openDatabase(':memory:');
  const errors: unknown[] = [];
  const sources: ProbeSources = {
    workbenchUrl: 'http://workbench', kegUrl: 'http://keg', now: () => NOW,
    reachable: async (url) => url !== 'http://keg',
    secretStore: async () => ({ reachable: false, state: 'sealed', checkedAt: '', lastReachedAt: null }),
    memoryUsage: async () => undefined,
    diskUsage: async () => ({ usedBytes: 95, totalBytes: 100 }),
  };
  const probes = { ...dependencyProbes(sources), GitHub: async () => { throw new Error(SECRET); } };
  await sampleDependencies({ db, probes, now: () => NOW, onError: (error) => errors.push(error) }, new AbortController().signal);
  const rows = db.prepare('SELECT dependency, ok FROM dependency_samples ORDER BY dependency').all().map((row) => [row['dependency'], row['ok']]);
  assert.deepEqual(rows, [['Claude', 1], ['Keg', 0], ['Workbench', 1], ['host disk', 0], ['vault', 0]]);
  assert.equal(errors.length, 1);
});

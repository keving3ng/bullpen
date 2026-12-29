import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { CommitComparison } from '../clients/github-commits.js';
import { createWorkbenchObservedRecorder } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { openDatabase } from '../store/db.js';
import { createReleaseObserver } from './observer.js';
import type { ReleaseJobClaim } from './observer.js';

const NOW = 1_800_000_000_000;
const LONG_AGO = NOW / 1000 - 3600;
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const PROJECT = { name: 'workbench', workbenchProject: 'workbench', repo: 'https://github.com/o/workbench', deploy: { kind: 'keg', kegService: 'workbench' } } as ProjectConfig;

interface World {
  releases: unknown;
  comparison: CommitComparison;
  claim: ReleaseJobClaim;
  refusal: string | undefined;
}

function release(id: string, commit: string | null, created = LONG_AGO): unknown {
  return { items: [{ id, commit, created }] };
}

function harness(db: DatabaseSync = openDatabase(':memory:')) {
  const world: World = { releases: release('r1', A), comparison: { status: 'ahead', commits: [B, C], complete: true }, claim: 'none', refusal: undefined };
  const posted: Array<Record<string, unknown>> = [];
  const warnings: string[] = [];
  const fakeFetch: typeof fetch = async (_url, init) => {
    if (world.refusal !== undefined) return Response.json({ error: world.refusal }, { status: 400 });
    posted.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({}, { status: 201 });
  };
  const observe = createReleaseObserver({
    db,
    projects: [PROJECT],
    now: () => NOW,
    readReleases: async () => {
      if (world.releases instanceof Error) throw world.releases;
      return world.releases;
    },
    compare: async () => world.comparison,
    releaseJobClaim: () => world.claim,
    record: createWorkbenchObservedRecorder({ baseUrl: 'http://workbench', agent: 'bullpen-release', fetch: fakeFetch, token: 't' }),
    warn: (_project, message) => warnings.push(message),
  });
  return { db, world, posted, warnings, observe };
}

test('BULLPEN-608: a Keg release is recorded once, marked as observed, without confirmed or landed, covering the commits since the last one', async () => {
  const h = harness();
  await h.observe();
  h.world.releases = release('r2', C);
  await h.observe();
  await h.observe();
  assert.deepEqual(h.posted, [
    { project_id: 'workbench', commit_sha: A, release_id: 'r1', covers: [A], observed_from: 'keg' },
    { project_id: 'workbench', commit_sha: C, release_id: 'r2', covers: [C, B], observed_from: 'keg' },
  ]);
  assert.deepEqual(h.warnings, []);
});

test('BULLPEN-608: releases that must not be recorded as live are not', async () => {
  const cases: Array<[string, Partial<World>, RegExp | undefined]> = [
    ['rolled back to an older commit', { releases: release('r2', B), comparison: { status: 'behind', commits: [], complete: true } }, /older than/],
    ['still inside the health watch', { releases: release('r2', B, NOW / 1000 - 60) }, undefined],
    ['same commit deployed again', { releases: release('r2', A) }, undefined],
    ['release job still working on it', { releases: release('r2', B), claim: 'working' }, undefined],
    ['release job already recorded it', { releases: release('r2', B), claim: 'recorded' }, undefined],
    ['no commit on the release', { releases: release('r2', null) }, /records no commit/],
    ['refused release list', { releases: new Error('Credential does not permit this operation') }, /does not permit/],
    ['unreadable release list', { releases: { nothing: true } }, /no items/],
  ];
  for (const [name, change, warning] of cases) {
    const h = harness();
    await h.observe();
    Object.assign(h.world, change);
    await h.observe();
    await h.observe();
    assert.equal(h.posted.length, 1, name);
    assert.equal(h.warnings.length, warning === undefined ? 0 : 1, name);
    if (warning !== undefined) assert.match(h.warnings.join(), warning, name);
  }
});

test('BULLPEN-608: a record Workbench refuses is warned about and sent again later, also after a restart', async () => {
  const h = harness();
  h.world.refusal = 'Unknown live release fields: observed_from';
  await h.observe();
  await h.observe();
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings.join(), /observed_from/);
  const restarted = harness(h.db);
  await restarted.observe();
  assert.equal(restarted.posted.length, 1);
});

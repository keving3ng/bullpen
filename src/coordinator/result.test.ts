import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readResult } from './result.js';

function writeTemp(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'bullpen-result-'));
  const path = join(dir, 'result.json');
  writeFileSync(path, content);
  return path;
}

const DONE = {
  status: 'done',
  summary: 'Shipped it',
  evidence: { commit: 'abc123', release_id: 'rel-1', image: 'img@sha256:1', job_id: 'job-1', url: 'https://x', health: '200 OK' },
};

test('readResult parses a valid done result', () => {
  assert.deepEqual(readResult(writeTemp(JSON.stringify(DONE))), DONE);
});

test('readResult parses a blocked result with blocker_reason', () => {
  const blocked = { status: 'blocked', summary: 'Could not build', evidence: {}, blocker_reason: 'tests fail' };
  assert.deepEqual(readResult(writeTemp(JSON.stringify(blocked))), blocked);
});

test('readResult returns undefined for missing file, bad JSON and bad schema', () => {
  assert.equal(readResult(join(tmpdir(), 'definitely-missing-bullpen-result.json')), undefined);
  assert.equal(readResult(writeTemp('{not json')), undefined);
  assert.equal(readResult(writeTemp(JSON.stringify({ status: 'done', summary: '' }))), undefined);
});

test('done without release_id or health is invalid', () => {
  const noRelease = { ...DONE, evidence: { health: '200 OK' } };
  const noHealth = { ...DONE, evidence: { release_id: 'rel-1' } };
  assert.equal(readResult(writeTemp(JSON.stringify(noRelease))), undefined);
  assert.equal(readResult(writeTemp(JSON.stringify(noHealth))), undefined);
});

test('a result file that is a symlink is refused (root must not follow a coordinator-planted link)', () => {
  const target = writeTemp(JSON.stringify(DONE));
  const link = join(mkdtempSync(join(tmpdir(), 'bullpen-result-')), 'result.json');
  symlinkSync(target, link);
  assert.notEqual(readResult(target), undefined);
  assert.equal(readResult(link), undefined);
});

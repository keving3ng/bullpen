import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_RESULT_BYTES, readResult } from './result.js';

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

test('BULLPEN-479: a bad evidence field is dropped from a blocked result and still rejects a done one', () => {
  const blocked = { status: 'blocked', summary: 'Needs a decision', evidence: { commit: 'abc1234', job_id: 7, url: null }, blocker_reason: 'pick one' };
  assert.deepEqual(readResult(writeTemp(JSON.stringify(blocked))), { ...blocked, evidence: { commit: 'abc1234' } });
  assert.deepEqual(readResult(writeTemp(JSON.stringify({ ...blocked, evidence: 'none' })))?.evidence, {});
  assert.equal(readResult(writeTemp(JSON.stringify({ ...DONE, evidence: { ...DONE.evidence, job_id: 7 } }))), undefined);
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

test('a FIFO at the result path is an invalid result and does not hang', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'bullpen-result-')), 'result.json');
  assert.equal(spawnSync('mkfifo', [path]).status, 0);
  assert.equal(readResult(path), undefined);
});

test('a result file over MAX_RESULT_BYTES is an invalid result', () => {
  assert.equal(MAX_RESULT_BYTES, 64 * 1024);
  const padded = { ...DONE, summary: 'x'.repeat(MAX_RESULT_BYTES) };
  assert.equal(readResult(writeTemp(JSON.stringify(padded))), undefined);
  const justUnder = { ...DONE, summary: 'x'.repeat(MAX_RESULT_BYTES - 1000) };
  assert.notEqual(readResult(writeTemp(JSON.stringify(justUnder))), undefined);
});

test('a directory at the result path is an invalid result', () => {
  assert.equal(readResult(mkdtempSync(join(tmpdir(), 'bullpen-result-'))), undefined);
});

test('BENCH-441: blocker_cause keeps user_input or release; any other value reads as unset and the result stays valid', () => {
  const blocked = { status: 'blocked', summary: 'Waiting', evidence: {}, blocker_reason: 'approval', blocker_cause: 'user_input' };
  assert.deepEqual(readResult(writeTemp(JSON.stringify(blocked))), blocked);
  assert.equal(readResult(writeTemp(JSON.stringify({ ...blocked, blocker_cause: 'release' })))?.blocker_cause, 'release', 'BENCH-441');
  const resource = readResult(writeTemp(JSON.stringify({ ...blocked, blocker_cause: 'resource' })));
  assert.equal(resource?.status, 'blocked');
  assert.equal(resource?.blocker_cause, undefined);
});

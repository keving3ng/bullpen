import { test } from 'node:test';
import assert from 'node:assert/strict';
import { killsBetween, readMemoryKills, testFailureOf, testFailureSummary } from './test-failure.js';
import type { TestRun } from './test-failure.js';

const ENDED = 'run-tests: ended: ';

test('BULLPEN-786: each way the release tests can end is named, with the files and tests involved', () => {
  const failing = 'test at dist/a.test.js:3:1\n✖ heartbeat is flaky (12.5ms)\n';
  const cases: [TestRun, RegExp][] = [
    [{ code: 137, signal: 'SIGKILL', output: 'ok', memoryKills: { read: true, value: 2 }, stopped: false }, /^the container ran out of memory while they ran, processes killed: 2$/],
    [{ code: 1, output: `${ENDED}{"code":null,"signal":"SIGKILL","silenceLimitSeconds":60,"running":["dist/b.test.js","x; rejected"]}`, memoryKills: { read: false, error: new Error('gone') }, stopped: false }, /^killed after 60s with no output; still running: dist\/b\.test\.js$/],
    [{ code: 1, signal: 'SIGKILL', output: 'cut off', stopped: true }, /^stopped by the release before they ended$/],
    [{ code: 1, signal: 'SIGSEGV', output: `${ENDED}{not json}`, stopped: false }, /^killed by SIGSEGV$/],
    [{ code: 1, output: `${failing}${ENDED}{"code":1,"signal":null,"running":[]}`, stopped: false }, /^exit code 1; failed: dist\/a\.test\.js$/],
  ];
  for (const [run, expected] of cases) assert.match(testFailureSummary(testFailureOf(run, (text) => text)), expected, run.output);
  assert.deepEqual(testFailureOf({ code: 1, output: failing, stopped: false }, (text) => text).failedTests, ['heartbeat is flaky']);
});

test('BULLPEN-786: names taken from the runner and its output are redacted, bounded and kept inside dist', () => {
  const token = `ghp_${'A'.repeat(36)}`;
  const secret = 'registered-secret-value';
  const many = Array.from({ length: 30 }, (_, index) => `dist/f${index}.test.js`);
  const running = [`dist/${token}.test.js`, `dist/${secret}.test.js`, 'dist/../../etc/x.test.js', `dist/${'y'.repeat(300)}.test.js`, ...many];
  const failed = running.map((file) => `test at ${file}:1:1`).join('\n');
  const redact = (text: string): string => text.replaceAll(secret, '[redacted]');
  const report = testFailureOf({ code: 1, output: `${failed}\n${ENDED}${JSON.stringify({ code: 1, signal: null, running })}`, stopped: false }, redact);
  assert.deepEqual(report.running, many.slice(0, 10));
  assert.equal(report.failedFiles.length, 10);
  const unread = testFailureOf({ code: 1, output: `${ENDED}{"x": ${secret} ${token}}`, stopped: false }, redact);
  const kept = JSON.stringify([report, unread]);
  assert.deepEqual([kept.includes(token), kept.includes(secret), [...report.running, ...report.failedFiles].join().includes('..')], [false, false, false], kept.slice(0, 200));
});

test('BULLPEN-786: the kept end of the output is redacted before it is cut', () => {
  const secret = 'registered-secret-value';
  const output = `${secret}${'x'.repeat(3990)}`;
  const { outputTail } = testFailureOf({ code: 1, output, stopped: false }, (text) => text.replaceAll(secret, '[redacted]'));
  assert.equal(outputTail.includes('secret'), false, outputTail.slice(0, 40));
});

test('BULLPEN-786: the memory kill count is read from the container, and an unreadable count is unknown', async () => {
  const before = await readMemoryKills(async () => 'low 0\noom 1\noom_kill 3\n');
  const after = await readMemoryKills(async () => 'oom_kill 5\n');
  const unread = await readMemoryKills(async () => { throw new Error('missing'); });
  assert.deepEqual(killsBetween(before, after), { read: true, value: 2 });
  assert.deepEqual([unread.read, killsBetween(before, unread).read, killsBetween(unread, after).read], [false, false, false]);
  assert.equal(testFailureOf({ code: 1, output: '', memoryKills: unread, stopped: false }, (text) => text).memoryUnread, 'missing');
});

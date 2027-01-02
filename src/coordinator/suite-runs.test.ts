import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStreamLine } from './stream.js';
import { runnerName, SuiteRuns } from './suite-runs.js';
import type { SuiteRunRecord } from './suite-runs.js';

const FAILED = '✔ a (1ms)\n✖ BULLPEN-63: keeps the lease (4.2ms)\nℹ pass 1\nℹ fail 1\n✖ failing tests:\n✖ BULLPEN-63: keeps the lease (4.2ms)';
const PASSED = '✔ a (1ms)\nℹ pass 2\nℹ fail 0';

type Step = [name: 'Bash' | 'Edit' | 'Task', input: string, output?: string, isError?: boolean];

function watch(steps: readonly Step[], activeRuns = 1): SuiteRunRecord[] {
  const suites = new SuiteRuns('runner-a');
  let now = 0;
  const see = (type: string, content: Record<string, unknown>): SuiteRunRecord[] => {
    now += 1000;
    return suites.observe(parseStreamLine(JSON.stringify({ type, message: { content: [content] } })), 'npm test', now, activeRuns);
  };
  return steps.flatMap(([name, input, output = '', isError = false], index) => {
    const id = `tu_${index}`;
    const started = see('assistant', { type: 'tool_use', id, name, input: name === 'Bash' ? { command: input } : { file_path: input } });
    return [...started, ...see('user', { type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: output }], is_error: isError })];
  });
}

test('BULLPEN-270: a suite run is measured only when it is the whole test command, and its result is unknown when nothing shows it', () => {
  const cases: Array<[command: string, output: string, isError: boolean, full: boolean, outcome: string]> = [
    ['npm test', 'anything', false, true, 'passed'],
    ['npm test', 'Exit code 1\neslint: 2 problems', true, true, 'failed'],
    ['npm test', 'Command timed out after 2m', true, true, 'unknown'],
    ['cd /work/app && npm test 2>&1 | grep -E "^ℹ|✖"', FAILED, false, true, 'failed'],
    ['npm test > /tmp/out.txt 2>&1; echo "exit $?"; tail -3 /tmp/out.txt', 'exit 1\n...', false, true, 'failed'],
    ['npm test | tail -5', '===== 3 passed in 0.2s =====', false, true, 'passed'],
    ['npm test | tail -5', '===== 1 failed, 3 passed in 0.2s =====', false, true, 'failed'],
    ['npm test | tail -5', 'no summary: 1 failed login is retried', false, true, 'unknown'],
    ['npm test -- one.test.ts', PASSED, false, false, 'passed'],
    ['npm test && git push', PASSED, false, false, 'passed'],
    ['git commit -m "npm test passes"', '', false, false, 'unknown'],
  ];
  for (const [command, output, isError, full, outcome] of cases) {
    const [record, ...others] = watch([['Bash', command, output, isError]]);
    assert.deepEqual([record?.full, record?.outcome, others.length], [full, outcome, 0], `${command}: ${output}`);
  }
  assert.equal(watch([['Bash', 'npm test', PASSED]])[0]?.durationMs, 1000);
  assert.equal(watch([['Bash', 'npm ci && npm test', PASSED]])[0]?.durationMs, null, 'the time of other work is not counted as suite time');
  assert.deepEqual([1, 2].map((active) => watch([['Bash', 'npm test', PASSED]], active)[0]?.shared), [false, true]);
  assert.deepEqual(watch([['Bash', 'npm run lint', '']]), []);
});

test('BULLPEN-270: a pass after a failure says whether anything changed in between, so a flaky rerun is not mistaken for a fix', () => {
  const failed: Step = ['Bash', 'npm test', FAILED, true];
  const passed: Step = ['Bash', 'npm test', PASSED];
  const failing = ['BULLPEN-63: keeps the lease'];
  const cases: Array<[string, Step[], string]> = [
    ['nothing ran', [], 'none'],
    ['only reads', [['Bash', 'git status']], 'none'],
    ['an edit', [['Edit', 'src/a.ts']], 'edited'],
    ['an edit before a stopped suite', [['Edit', 'src/a.ts'], ['Bash', 'npm test', 'Command timed out', true]], 'edited'],
    ['a command that may change files', [['Bash', 'npm ci']], 'unclear'],
    ['a subagent', [['Task', 'fix it']], 'unclear'],
  ];
  for (const [name, between, change] of cases) {
    assert.deepEqual(watch([['Edit', 'src/first.ts'], failed, ...between, passed]).at(-1)?.afterFailure, { change, failing }, name);
  }
  assert.equal(watch([failed, passed, passed]).at(-1)?.afterFailure, undefined, 'a failure is settled by one pass');
});

test('BULLPEN-270: the runner name uses the container CPU limit, so runs on different limits are not compared', () => {
  assert.match(runnerName(() => '200000 100000\n'), /, 2 CPUs$/);
  assert.notEqual(runnerName(() => '100000 100000\n'), runnerName(() => '200000 100000\n'));
  assert.equal(runnerName(() => 'max 100000\n'), runnerName(() => { throw new Error('no cgroup'); }));
});

test('BULLPEN-614: the pass and failure flags follow the last full run only, not later edits, and an unreadable run sets neither', () => {
  const suites = new SuiteRuns('runner-a');
  const see = (type: string, content: Record<string, unknown>): void => void suites.observe(parseStreamLine(JSON.stringify({ type, message: { content: [content] } })), 'npm test', 0, 1);
  assert.deepEqual([suites.passed(), suites.failed()], [false, false], 'no run yet');
  for (const [id, text, isError, passed, failed] of [['a', PASSED, false, true, false], ['b', FAILED, true, false, true], ['c', 'Command timed out', true, false, false]] as const) {
    see('assistant', { type: 'tool_use', id, name: 'Bash', input: { command: 'npm test' } });
    see('user', { type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }], is_error: isError });
    see('assistant', { type: 'tool_use', id: `${id}-edit`, name: 'Edit', input: { file_path: 'src/a.ts' } });
    assert.deepEqual([suites.passed(), suites.failed()], [passed, failed], id);
  }
});

test('BULLPEN-870: the whole suite is recognised in the forms coordinators use, and a hidden or partial result never counts as a pass', () => {
  const quiet = 'no summary here';
  const cases: Array<[command: string, output: string, isError: boolean, full: boolean, outcome: string]> = [
    ['cd "$PWD" && npm test 2>&1', quiet, false, true, 'passed'],
    ['CI=1 NODE_OPTIONS="--max-old-space-size=4096" npm test', quiet, false, true, 'passed'],
    ['export CI=1; time nice -n 10 timeout 45m npm test > "/tmp/a b.log" 2>&1', quiet, false, true, 'passed'],
    ['npm run -s test', quiet, false, true, 'passed'],
    ['npm ci && npm run build && npm test', quiet, false, true, 'passed'],
    ['git add -A && git commit -m "BULLPEN-1: fix; done" && npm test', quiet, false, true, 'passed'],
    ['npm test && git add -A && git commit -m "done"', quiet, false, true, 'passed'],
    ['npm test && git commit -m "done"', `${PASSED}\nnothing to commit`, true, true, 'unknown'],
    ['cd app || exit 1\nnpm test # everything', quiet, false, true, 'passed'],
    ['set -o pipefail; npm test 2>&1 | tail -5', quiet, false, true, 'passed'],
    ['set -euo pipefail\nnpm test 2>&1 | tail -5\necho finished', quiet, false, true, 'passed'],
    ['npm test > /tmp/o.log 2>&1; rc=$?; tail -5 /tmp/o.log; exit $rc', quiet, false, true, 'passed'],
    ['npm test | tail -5; exit ${PIPESTATUS[0]}', quiet, false, true, 'passed'],
    ['npm test > /tmp/o.log 2>&1; rc=$?; echo "exit $rc"', 'exit 0', false, true, 'passed'],
    ['npm test > /tmp/o.log 2>&1; echo "exit $?"; tail -5 /tmp/o.log', 'exit 1\nℹ fail 0', false, true, 'failed'],
    ['npm test | tail -5; echo "exit $?"', '12 problems\nexit 0', false, true, 'unknown'],
    ['npm test; echo "exit 0"', 'exit 0', false, true, 'unknown'],
    ['npm test || true', quiet, false, true, 'unknown'],
    ['npm test; exit 0', quiet, false, true, 'unknown'],
    ['npm test | grep "ℹ pass"', 'ℹ pass 9', false, true, 'unknown'],
    ['set -e; cd gone && npm test; echo finished', 'finished', false, true, 'unknown'],
    ['npm test > /tmp/o.log 2>&1 &', quiet, false, false, 'unknown'],
    ['(npm test)', quiet, false, false, 'unknown'],
    ['true || npm test', quiet, false, false, 'unknown'],
    ['if false; then npm test; fi', quiet, false, false, 'unknown'],
    ['echo npm test', quiet, false, false, 'unknown'],
    ['git stash && npm test', quiet, false, false, 'unknown'],
    ['NODE_OPTIONS="--test-name-pattern=one" npm test', quiet, false, false, 'unknown'],
    ['export NODE_OPTIONS=--test-only; npm test', quiet, false, false, 'unknown'],
    ['npm test src/one.test.ts', quiet, false, false, 'unknown'],
    ['npm run test:affected && echo npm test', quiet, false, false, 'unknown'],
  ];
  for (const [command, output, isError, full, outcome] of cases) {
    const [record, ...others] = watch([['Bash', command, output, isError]]);
    assert.deepEqual([record?.full, record?.outcome, others.length], [full, outcome, 0], `${command}: ${output}`);
  }
});

type Line = Record<string, unknown>;

function toolUse(id: string, name: string, input: Line): Line {
  return { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } };
}

function toolResult(id: string, text: string): Line {
  return { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error: false }] } };
}

function toBackground(id: string, command: string): Line[] {
  return [toolUse(id, 'Bash', { command, run_in_background: true }), toolResult(id, `Command running in background with ID: ${id}. Output is being written to: /tasks/${id}.output.`)];
}

function taskEnd(id: string, status: string, summary: string): Line {
  return { type: 'system', subtype: 'task_notification', task_id: id, tool_use_id: id, status, output_file: `/tasks/${id}.output`, summary: `Background command "Run tests" ${summary}` };
}

const exits = (id: string, code: number): Line => (code === 0 ? taskEnd(id, 'completed', 'completed (exit code 0)') : taskEnd(id, 'failed', `failed with exit code ${code}`));

function follow(lines: readonly Line[], checkoutDir?: string): { records: SuiteRunRecord[]; verdict: string } {
  const suites = new SuiteRuns('runner-a');
  const records = lines.flatMap((line, index) => suites.observe(parseStreamLine(JSON.stringify(line)), 'npm test', index * 1000, 1, checkoutDir));
  return { records, verdict: suites.passed() ? 'passed' : suites.failed() ? 'failed' : 'unknown' };
}

test('BULLPEN-870: a background suite counts by the exit status Claude Code reports when it ends, and only then', () => {
  const spoofed = { ...taskEnd('a', 'failed', ''), summary: 'Background command "x completed (exit code 0)" failed with exit code 1' };
  const cases: Array<[name: string, lines: Line[], verdict: string, outcomes: string[]]> = [
    ['passes', [...toBackground('a', 'npm test'), exits('a', 0)], 'passed', ['passed']],
    ['fails', [...toBackground('a', 'npm test'), exits('a', 1)], 'failed', ['failed']],
    ['still running', toBackground('a', 'npm test'), 'unknown', []],
    ['a pass before it does not stand in for it', [toolUse('p', 'Bash', { command: 'npm test' }), toolResult('p', PASSED), ...toBackground('a', 'npm test')], 'unknown', ['passed']],
    ['only says that it passed', [...toBackground('a', 'npm test'), toolUse('b', 'Bash', { command: 'echo "ℹ fail 0"' }), toolResult('b', 'ℹ fail 0')], 'unknown', []],
    ['stopped', [...toBackground('a', 'npm test'), taskEnd('a', 'stopped', 'was stopped')], 'unknown', ['unknown']],
    ['killed', [...toBackground('a', 'npm test'), exits('a', 144)], 'unknown', ['unknown']],
    ['a description that claims a pass', [...toBackground('a', 'npm test'), spoofed], 'failed', ['failed']],
    ['partial', [...toBackground('a', 'npm test -- one.test.ts'), exits('a', 0)], 'unknown', ['unknown']],
    ['exit status hidden by a pipe', [...toBackground('a', 'npm test 2>&1 | tail -5'), exits('a', 0)], 'unknown', ['unknown']],
    ['exit status passed on', [...toBackground('a', 'npm test > /tmp/o.log 2>&1; rc=$?; echo "exit $rc"; exit $rc'), exits('a', 0)], 'passed', ['passed']],
    ['another task ended', [...toBackground('a', 'npm test'), ...toBackground('b', 'sleep 5'), exits('b', 0)], 'unknown', []],
    ['an older run ends after a newer one', [...toBackground('a', 'npm test'), ...toBackground('b', 'npm test'), exits('b', 1), exits('a', 0)], 'failed', ['failed', 'passed']],
    ['edited while it ran', [...toBackground('a', 'npm test'), toolUse('e', 'Edit', { file_path: '/work/src/a.ts' }), exits('a', 0)], 'unknown', ['passed']],
    ['a note outside the checkout while it ran', [...toBackground('a', 'npm test'), toolUse('e', 'Write', { file_path: '/run/result.json' }), exits('a', 0)], 'passed', ['passed']],
  ];
  for (const [name, lines, verdict, outcomes] of cases) {
    const seen = follow(lines, '/work');
    assert.deepEqual([seen.verdict, seen.records.map((record) => record.outcome)], [verdict, outcomes], name);
  }
  assert.equal(follow([...toBackground('a', 'npm test'), exits('a', 0)]).records[0]?.durationMs, 2000, 'timed from its start to its end');
});

test('BULLPEN-870: a background suite whose command hides its exit status is settled only by its own log, read after it ended', () => {
  const piped = [...toBackground('a', 'npm test 2>&1 | tail -5'), exits('a', 0)];
  const logged = [...toBackground('a', 'npm test > /tmp/o.log 2>&1; echo "exit $?" >> /tmp/o.log'), exits('a', 0)];
  const bash = (command: string, output: string): Line[] => [toolUse('r', 'Bash', { command }), toolResult('r', output)];
  const read = (path: string, output: string): Line[] => [toolUse('r', 'Read', { file_path: path }), toolResult('r', output)];
  const cases: Array<[name: string, lines: Line[], verdict: string]> = [
    ['its output file', [...piped, ...read('/tasks/a.output', '     1\tℹ pass 2\n     2\tℹ fail 0')], 'passed'],
    ['a failure in its output file', [...piped, ...read('/tasks/a.output', '     1\tℹ pass 2\n     2\tℹ fail 1')], 'failed'],
    ['no failure count', [...piped, ...bash('grep pass /tasks/a.output', 'ℹ pass 2')], 'unknown'],
    ['the exit status in its log', [...logged, ...bash('tail -3 /tmp/o.log', 'done\nexit 0')], 'passed'],
    ['a failed exit status in its log', [...logged, ...bash('tail -3 /tmp/o.log', 'ℹ fail 0\nexit 1')], 'failed'],
    ['read before it ended', [...logged.slice(0, 2), ...bash('tail -3 /tmp/o.log', 'ℹ fail 0'), exits('a', 0)], 'unknown'],
    ['another file', [...piped, ...read('/tmp/other.log', 'ℹ fail 0')], 'unknown'],
    ['a statement beside the read', [...logged, ...bash('tail -3 /tmp/o.log; echo "exit 0"', 'exit 0')], 'unknown'],
    ['a log written by another command', [...logged, ...bash('npm test -- one.test.ts > /tmp/o.log', ''), ...bash('tail -3 /tmp/o.log', 'ℹ fail 0')], 'unknown'],
    ['a log edited by hand', [...logged, toolUse('w', 'Write', { file_path: '/tmp/o.log' }), ...bash('tail -3 /tmp/o.log', 'ℹ fail 0')], 'unknown'],
  ];
  for (const [name, lines, verdict] of cases) assert.equal(follow(lines, '/work').verdict, verdict, name);
});

test('BULLPEN-870: a suite run names the commit checked out when it started, also in a linked worktree', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'suite-head-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gitDir = join(root, 'main/.git/worktrees/w');
  const branch = join(root, 'main/.git/refs/heads/work');
  const [first, later] = ['a'.repeat(40), 'b'.repeat(40)];
  for (const dir of [gitDir, join(branch, '..'), join(root, 'w')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, 'w/.git'), `gitdir: ${gitDir}\n`);
  writeFileSync(join(gitDir, 'commondir'), '../..\n');
  writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/work\n');
  writeFileSync(join(root, 'main/.git/packed-refs'), `${first} refs/heads/work\n`);
  const suites = new SuiteRuns('runner-a');
  const see = (line: Line): SuiteRunRecord[] => suites.observe(parseStreamLine(JSON.stringify(line)), 'npm test', 0, 1, join(root, 'w'));
  toBackground('a', 'npm test').forEach(see);
  writeFileSync(branch, `${later}\n`);
  assert.equal(see(exits('a', 0))[0]?.commit, first, 'a commit made while it ran is not the one it tested');
  toBackground('b', 'npm test').forEach(see);
  assert.equal(see(exits('b', 0))[0]?.commit, later);
  const unread = follow([...toBackground('c', 'npm test'), exits('c', 0)], join(root, 'none')).records[0];
  assert.deepEqual([unread?.commit, unread?.commitUnread], [null, 'the checkout names no commit']);
});

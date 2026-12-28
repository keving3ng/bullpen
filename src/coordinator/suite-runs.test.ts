import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStreamLine } from './stream.js';
import { runnerName, SuiteRuns } from './suite-runs.js';
import type { SuiteRunRecord } from './suite-runs.js';

const FAILED = '✔ a (1ms)\n✖ BULLPEN-63: keeps the lease (4.2ms)\nℹ pass 1\nℹ fail 1\n✖ failing tests:\n✖ BULLPEN-63: keeps the lease (4.2ms)';
const PASSED = '✔ a (1ms)\nℹ pass 2\nℹ fail 0';

type Step = [name: 'Bash' | 'Edit' | 'Write' | 'Task', input: string, output?: string, isError?: boolean];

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
    ['npm test', 'Command running in background with ID: b1', false, true, 'unknown'],
    ['npm test -- one.test.ts', PASSED, false, false, 'passed'],
    ['npm test && git push', PASSED, false, false, 'passed'],
    ['git commit -m "npm test passes"', '', false, false, 'unknown'],
  ];
  for (const [command, output, isError, full, outcome] of cases) {
    const [record, ...others] = watch([['Bash', command, output, isError]]);
    assert.deepEqual([record?.full, record?.outcome, others.length], [full, outcome, 0], `${command}: ${output}`);
  }
  assert.equal(watch([['Bash', 'npm test', PASSED]])[0]?.durationMs, 1000);
  assert.equal(watch([['Bash', 'npm test', 'Command running in background with ID: b1']])[0]?.durationMs, null, 'a run sent to the background has no known time');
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

test('BULLPEN-614: tests count as passed only when the last full run passed and nothing was edited since', () => {
  const cases: Array<[name: string, steps: Step[], passed: boolean]> = [
    ['nothing run', [], false],
    ['a partial run', [['Bash', 'npm test -- one.test.ts', PASSED]], false],
    ['passed, then committed', [['Bash', 'npm test', PASSED], ['Bash', 'git commit -m x']], true],
    ['failed', [['Bash', 'npm test', FAILED, true]], false],
    ['edited after passing', [['Bash', 'npm test', PASSED], ['Edit', 'src/a.ts']], false],
    ['passed, then added, committed and pushed', [['Bash', 'npm test', PASSED], ['Bash', 'git add -A && git commit -m "$(cat <<\'EOF\'\nfix; the (timer)\nEOF\n)" && git push origin HEAD:main 2>&1 | tail -3']], true],
    ['edited through the shell', [['Bash', 'npm test', PASSED], ['Bash', "sed -i 's/a/b/' src/a.ts && git commit -am x"]], false],
    ['rebased onto untested code', [['Bash', 'npm test', PASSED], ['Bash', 'git rebase origin/main && git push']], false],
    ['output written over a file', [['Bash', 'npm test', PASSED], ['Bash', 'git show HEAD~1:src/a.ts > src/a.ts']], false],
    ['a command hidden in a commit message', [['Bash', 'npm test', PASSED], ['Bash', 'git commit -m "$(rm src/a.ts)"']], false],
    ['deployed and wrote its result after pushing', [['Bash', 'npm test', PASSED], ['Bash', 'git commit -m x && git push'], ['Bash', 'npm run deploy'], ['Write', '/tmp/result.json']], true],
    ['reverted after the tested commit', [['Bash', 'npm test', PASSED], ['Bash', 'git commit -m x'], ['Bash', 'git revert --no-edit HEAD~1']], false],
    ['committed, pushed and deployed in one line, then read', [['Bash', 'npm test', PASSED], ['Bash', 'git commit -m x && git push 2>/dev/null && npm run deploy'], ['Bash', 'git rev-parse HEAD^{commit}']], true],
    ['edited by the test command line', [['Bash', "npm test; sed -i 's/a/b/' src/a.ts", PASSED]], false],
    ['edited, then committed', [['Bash', 'npm test', PASSED], ['Edit', 'src/a.ts'], ['Bash', 'git commit -am x']], false],
    ['a subagent started', [['Bash', 'npm test', PASSED], ['Task', 'fix it']], false],
    ['a later run whose result is unknown', [['Bash', 'npm test', PASSED], ['Bash', 'npm test', 'Command running in background with ID: b1']], false],
  ];
  for (const [name, steps, passed] of cases) {
    const suites = new SuiteRuns('runner-a');
    steps.forEach(([tool, input, output = '', isError = false], index) => {
      const see = (type: string, content: Record<string, unknown>): void => void suites.observe(parseStreamLine(JSON.stringify({ type, message: { content: [content] } })), 'npm test', index, 1);
      see('assistant', { type: 'tool_use', id: `tu_${index}`, name: tool, input: tool === 'Bash' ? { command: input } : { file_path: input } });
      see('user', { type: 'tool_result', tool_use_id: `tu_${index}`, content: [{ type: 'text', text: output }], is_error: isError });
    });
    assert.equal(suites.passed(), passed, name);
  }
});

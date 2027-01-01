import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { buildClaudeArgs, claudeSpawnOptions, SIGNAL_EXIT_CODE, streamChild } from './attempt.js';

test('claudeSpawnOptions runs the coordinator as the coord uid/gid when configured', () => {
  const options = claudeSpawnOptions({ cwd: '/data/repos/x', env: { PATH: '/usr/bin' }, user: { uid: 1001, gid: 1002 } });
  assert.equal(options.uid, 1001);
  assert.equal(options.gid, 1002);
  assert.equal(options.cwd, '/data/repos/x');
  assert.deepEqual(options.env, { PATH: '/usr/bin' });
  assert.equal(options.detached, true);
  assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
});

test('claudeSpawnOptions carries no uid/gid when isolation is off', () => {
  const options = claudeSpawnOptions({ cwd: '/w', env: {}, user: undefined });
  assert.equal('uid' in options, false);
  assert.equal('gid' in options, false);
});

test('overflow args include --max-budget-usd 10', () => {
  const args = buildClaudeArgs('do it', 'opus', { maxBudgetUsd: 10 });
  const flag = args.indexOf('--max-budget-usd');
  assert.ok(flag > 0);
  assert.equal(args[flag + 1], '10');
  assert.equal(args[0], '-p');
  assert.equal(args[1], 'do it');
});

test('subscription runs carry no budget flag', () => {
  assert.equal(buildClaudeArgs('do it', 'opus').includes('--max-budget-usd'), false);
  assert.equal(buildClaudeArgs('do it', 'opus', {}).includes('--max-budget-usd'), false);
});

test('BULLPEN-70: claude is spawned directly (no shell, no forking wrapper), so the child pid is the claude process the resource guard roots at', () => {
  const options = claudeSpawnOptions({ cwd: '/data/repos/x', env: { PATH: '/usr/bin' }, user: { uid: 1001, gid: 1002 } });
  assert.equal(options.shell, undefined);
  assert.equal(options.detached, true);
  assert.equal(options.uid, 1001);
});

test('BULLPEN-70: coordinators start no MCP servers (--strict-mcp-config, no --mcp-config)', () => {
  const args = buildClaudeArgs('do it', 'opus');
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(args.includes('--mcp-config'), false);
});

test('BULLPEN-703: a coordinator disallows only the tools no run uses, and the next argument is a flag, so the list ends there', () => {
  const args = buildClaudeArgs('do it', 'opus');
  const flag = args.indexOf('--disallowedTools');
  assert.deepEqual(args[flag + 1]?.split(',').sort(), [
    'CronCreate', 'CronDelete', 'CronList', 'EnterWorktree', 'ExitWorktree', 'ListAgents',
    'PushNotification', 'RemoteTrigger', 'SavePlugin', 'ScheduleWakeup', 'SendMessage', 'Workflow',
  ]);
  assert.match(args[flag + 2] ?? '', /^--/);
});

test('BULLPEN-173: a coordinator states its effort (medium on Opus and Sonnet, high on Haiku); Sonnet falls back to the earlier Sonnet', () => {
  const effortOf = (model: string): string | undefined => buildClaudeArgs('do it', model).join(' ').match(/--effort (\w+)/)?.[1];
  assert.deepEqual(['claude-opus-5-6', 'opus', 'haiku', 'claude-haiku-5-5'].map(effortOf), ['medium', 'medium', 'high', 'high']);
  assert.match(buildClaudeArgs('do it', 'claude-sonnet-5-6').join(' '), /--model claude-sonnet-5-6 --effort medium --fallback-model claude-sonnet-5-5 /);
});

test('BULLPEN-336: a stdout error ends streamChild with a reported failure and stops the child, not a hang or a crash', async () => {
  const child = spawn(process.execPath, ['-e', 'console.log("a"); setTimeout(() => {}, 30_000)'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const lines: string[] = [];
  const exit = await streamChild(child, (line) => {
    lines.push(line);
    child.stdout.destroy(new Error('stdout broke'));
  }, (text) => text);
  assert.deepEqual(lines, ['a']);
  assert.equal(exit.stdoutError, 'stdout broke');
  assert.equal(exit.code, SIGNAL_EXIT_CODE);
});

test('BULLPEN-336: a stderr error leaves the child to finish normally and records stderr lost, without failing the run', async () => {
  const child = spawn(process.execPath, ['-e', 'console.log("a"); setTimeout(() => console.log("b"), 200)'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const lines: string[] = [];
  const exit = await streamChild(child, (line) => {
    lines.push(line);
    child.stderr.destroy(new Error('stderr broke'));
  }, (text) => text);
  assert.deepEqual(lines, ['a', 'b'], 'stdout, which carries the result, is read to the end');
  assert.equal(exit.stderrError, 'stderr broke');
  assert.equal(exit.stdoutError, undefined);
  assert.equal(exit.code, 0, 'the child was not killed');
});

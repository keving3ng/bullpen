import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildClaudeArgs, claudeSpawnOptions } from './attempt.js';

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

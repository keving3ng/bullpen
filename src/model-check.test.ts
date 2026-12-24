import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { exitCodeFor, installEnv, judgeProbe, MODEL_CLASSES, probeEnv } from './model-check.js';
import type { ModelClass } from './model-check.js';

const [opus] = MODEL_CLASSES as [ModelClass];

interface Probe {
  model?: string;
  costUSD?: number;
  numTurns?: number;
  output?: string;
  stderr?: string;
}

function probe({ model = 'claude-opus-5-6', costUSD = 0.051445, numTurns = 3, output = 'bullpen-model-probe', stderr = '' }: Probe): { stdout: string; stderr: string } {
  const usage = { inputTokens: 4, outputTokens: 132, cacheReadInputTokens: 5865, cacheCreationEphemeral5mInputTokens: 0, cacheCreationEphemeral1hInputTokens: 5952, costUSD };
  return { stdout: JSON.stringify({ is_error: false, num_turns: numTurns, structured_output: { output }, modelUsage: { [model]: usage } }), stderr };
}

test('a newer model is taken only when it is recognised, later, uses tools, returns structured output and costs no more', () => {
  const cases: [string, Probe, string][] = [
    ['the current model', {}, 'current'],
    ['the current model with the 1M suffix', { model: 'claude-opus-5-6[1m]' }, 'current'],
    ['a newer model at the same price', { model: 'claude-opus-6' }, 'newer'],
    ['a newer model that costs more', { model: 'claude-opus-6', costUSD: 0.07 }, 'failed'],
    ['an older model', { model: 'claude-opus-5-5' }, 'current'],
    ['another class', { model: 'claude-fable-6' }, 'failed'],
    ['no tool use', { model: 'claude-opus-6', numTurns: 1 }, 'failed'],
    ['wrong output', { model: 'claude-opus-6', output: 'sure' }, 'failed'],
    ['unknown to the CLI', { stderr: '[claude-code:unrecognized_model] {}' }, 'failed'],
  ];
  for (const [name, input, status] of cases) assert.equal(judgeProbe(opus, probe(input)).status, status, name);
});

test('the check exits 1 on any failure, 10 when a class has a newer model, else 0', () => {
  const current = { status: 'current' as const, line: '' };
  const newer = { status: 'newer' as const, line: '' };
  const bad = { status: 'failed' as const, line: '' };
  assert.deepEqual([[current, current], [current, newer], [newer, bad]].map(exitCodeFor), [0, 10, 1]);
});

test('the image installs the same CLI version the Agent SDK bundles, so both know the same models', () => {
  const sdk = dirname(createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk'));
  const bundled = /"claudeCodeVersion":\s*"([^"]+)"/.exec(readFileSync(join(sdk, 'package.json'), 'utf8'))?.[1];
  const pinned = /@anthropic-ai\/claude-code@([0-9.]+)/.exec(readFileSync(join(process.cwd(), 'Dockerfile'), 'utf8'))?.[1];
  assert.ok(bundled !== undefined, 'the SDK names its CLI version');
  assert.equal(pinned, bundled);
});

test('the freshly downloaded CLI package installs with no credential, and a probe gets only the Claude one', () => {
  const env = { PATH: '/bin', HOME: '/home/a', CLAUDE_CODE_OAUTH_TOKEN: 'claude', WORKBENCH_TOKEN: 'workbench' };
  assert.deepEqual(installEnv(env, '/tmp/x'), { PATH: '/bin', HOME: '/tmp/x' });
  assert.deepEqual(probeEnv(env), { PATH: '/bin', HOME: '/home/a', CLAUDE_CODE_OAUTH_TOKEN: 'claude' });
});

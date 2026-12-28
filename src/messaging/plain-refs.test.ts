import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plainMessage } from './plain-refs.js';

const CASES: readonly [string, string][] = [
  ['Changed: README.md, startup-context-audit.md (d3ff2f6..6d17680)', 'Changed: 2 files'],
  ['Tests fail in src/coordinator/supervisor.ts:120 and src/app.ts.', 'Tests fail in 2 files.'],
  ['Reviewer: `src/leon/persona.ts` drops the rule at 771276d.', 'Reviewer: a file drops the rule.'],
  ['See /data/repos/bullpen/docs/ first', 'See a folder first'],
  ['Edit ~/.claude/settings.json, .claude/** and Dockerfile', 'Edit 3 files'],
  ['Fixed at commit abc1234, see the log.', 'Fixed, see the log.'],
  ['Tests fail in the usage-limit code.\nDetails:\nsrc/usage/pacer.ts:40 expected 3', 'Tests fail in the usage-limit code.'],
  ['Blocked.\nDetails: log\n\nDecision:\n- Retry', 'Blocked.\n\nDecision:\n- Retry'],
  ['Tests fail. Details: npm ERR at line 3', 'Tests fail.'],
  ['Deploy failed. Details: exit 3. Decision: retry or stop?', 'Deploy failed. Decision: retry or stop?'],
  ['Deploy failed. Details: exit 3 Action: run it again', 'Deploy failed. Action: run it again'],
  ['Details: exit 3. Decision: retry or stop?', 'Decision: retry or stop?'],
  ['Failed. Details: GitHub Action: lint exit 3', 'Failed.'],
  ['Failed.\nDetails: GitHub Action: lint\nnpm ERR stack', 'Failed.'],
  ['Details:\nsrc/a.ts:3', 'Bullpen has an update with only technical details; they are in Workbench.'],
  ['d3ff2f6..6d17680', 'Bullpen has an update with only technical details; they are in Workbench.'],
  ['Blocked.\nDetails:\nsrc/a.ts:3\nDecision:\n- Retry', 'Blocked.\nDecision:\n- Retry'],
  ['Contact details: Kevin; reply /approve b1ce6fe', 'Contact details: Kevin; reply /approve b1ce6fe'],
  ['Please log in. Merged 3 commits at 771276d.', 'Please log in. Merged 3 commits.'],
  ['Keg cannot read /data (0711); reply /hold or /release.', 'Keg cannot read a folder (0711); reply /hold or /release.'],
  ['Blocked.\nDetails:\n```\nsrc/a.ts:3 error\n```', 'Blocked.'],
  ['Log:\n```\nsrc/a.ts:3 error at 771276d\n```', 'Log:\n```\na file error\n```'],
  ['Self-deploy b1ce6fe0d63d4bbeb4a6a3c4b881ad6e waits', 'Self-deploy waits'],
  ['Reply /approve 12 or /hold BULLPEN-3, and/or wait 24/7 until 12/07/2026.', 'Reply /approve 12 or /hold BULLPEN-3, and/or wait 24/7 until 12/07/2026.'],
  ['Open https://bullpen.example/web/login?t=abc123def456 now', 'Open https://bullpen.example/web/login?t=abc123def456 now'],
  ['Open kgeng.dev/web/login now', 'Open kgeng.dev/web/login now'],
  ['Node.js 22 on kgeng.dev and t.me, e.g. deadbeef or 2026120.', 'Node.js 22 on kgeng.dev and t.me, e.g. deadbeef or 2026120.'],
  ['Run 3f2a1b4c-1d2e-4f5a-9b8c-0d1e2f3a4b5c on bullpen/BULLPEN-79 for Keg/jonas-config', 'Run 3f2a1b4c-1d2e-4f5a-9b8c-0d1e2f3a4b5c on bullpen/BULLPEN-79 for Keg/jonas-config'],
  ['P0/P1/P2 wait', 'P0/P1/P2 wait'],
  ['Pick yes/no/maybe, or iOS/Android/web.', 'Pick yes/no/maybe, or iOS/Android/web.'],
  ['Edit src/leon and main.c', 'Edit 2 files'],
  ['Compare abc1234def/fed4321cba now', 'Compare now'],
  [`${' '.repeat(20_000)}a${' '.repeat(20_000)}b 771276d`, `${' '.repeat(20_000)}a b`],
  ['  - indented line\n\nsecond', '  - indented line\n\nsecond'],
];

test('BULLPEN-79: plainMessage rewrites file names, paths and hashes and keeps the rest', () => {
  for (const [input, expected] of CASES) assert.equal(plainMessage(input), expected, input);
});

test('BULLPEN-409: plainMessage preserves blank lines in fenced code and collapses them in prose', () => {
  const text = 'Run this:\n\n```\nfirst\n\n\nsecond\n```';
  assert.equal(plainMessage(text), text);
  assert.equal(
    plainMessage('Log:\n\n\n```\nopen README.md\n\n\nread src/app.ts\n```\n\n\nDone.'),
    'Log:\n\n```\nopen a file\n\n\nread a file\n```\n\nDone.',
  );
});

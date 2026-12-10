import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AUDIT_MODEL } from './audit/agent.js';
import { BLOG_MODEL } from './blog/draft.js';
import { buildClaudeArgs } from './coordinator/attempt.js';
import { LIVE_CHECK_MODEL } from './coordinator/live-check.js';
import { LEON_MODEL } from './leon/agent.js';
import { runtimePartsTable } from './runtime-parts.js';
import { fastModeOffArgs, fastModeOffOptions, RUNTIME_SETTINGS_FLAG } from './runtime-settings.js';
import { isolatedOptions } from './sdk-query.js';
import { REVIEWER_MODEL, reviewerArgs } from './selfdeploy/reviewer.js';
import { TRIAGE_MODEL } from './triage/agent.js';

const PIN_JSON = '{"fastMode":false}';

function withFlag<T>(value: string | undefined, body: () => T): T {
  const before = process.env[RUNTIME_SETTINGS_FLAG];
  if (value === undefined) delete process.env[RUNTIME_SETTINGS_FLAG];
  else process.env[RUNTIME_SETTINGS_FLAG] = value;
  try {
    return body();
  } finally {
    if (before === undefined) delete process.env[RUNTIME_SETTINGS_FLAG];
    else process.env[RUNTIME_SETTINGS_FLAG] = before;
  }
}

const SPAWN_SITES: [string, () => { args?: string[]; settings?: unknown }][] = [
  ['coordinator claude', () => ({ args: buildClaudeArgs('p', 'opus', { extraArgs: fastModeOffArgs() }) })],
  ['self-deploy reviewer', () => ({ args: reviewerArgs(fastModeOffArgs()) })],
  ['SDK parts (Tess, audit, blog, shadow)', () => ({ settings: isolatedOptions({ abort: new AbortController(), systemPrompt: 's', model: 'm', maxTurns: 1, serverName: 'x', tools: [], toolNames: [] }).settings })],
];

test('BULLPEN-145: with the flag exactly "on", every spawn site pins fast mode off; otherwise none does', () => {
  for (const [site, build] of SPAWN_SITES) {
    const pinned = withFlag('on', build);
    const hasPin = pinned.args === undefined ? JSON.stringify(pinned.settings) === PIN_JSON : pinned.args.join(' ').includes(`--settings ${PIN_JSON}`);
    assert.equal(hasPin, true, `${site} on`);
    for (const value of [undefined, '', 'off', '1', 'ON']) {
      const plain = withFlag(value, build);
      assert.equal(plain.settings, undefined, `${site} ${String(value)}`);
      assert.equal(plain.args?.includes('--settings') ?? false, false, `${site} ${String(value)}`);
    }
  }
  assert.deepEqual(fastModeOffOptions({ [RUNTIME_SETTINGS_FLAG]: 'on' }), { settings: { fastMode: false } });
});

test('BULLPEN-145: the runtime table is built from the constants the code runs on, fast mode pinned off everywhere', () => {
  const table = runtimePartsTable();
  const models = Object.fromEntries(table.map((row) => [row.part, row.model]));
  assert.equal(models['Leon'], LEON_MODEL);
  assert.equal(models['self-deploy reviewer'], REVIEWER_MODEL);
  assert.equal(models['Tess (triage)'], TRIAGE_MODEL);
  assert.equal(models['audit'], AUDIT_MODEL);
  assert.equal(models['blog drafts'], BLOG_MODEL);
  assert.equal(models['live check'], LIVE_CHECK_MODEL);
  assert.match(models['coordinators'] ?? '', /^opus \(sonnet for complexity 1-3/);
  assert.deepEqual([...new Set(table.map((row) => row.fastMode))], ['off (pinned)']);
});

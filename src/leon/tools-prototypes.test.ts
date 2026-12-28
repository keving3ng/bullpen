import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRunEnv } from '../coordinator/env.js';
import type { RunEnvInput } from '../coordinator/env.js';
import { prototypeCredentialHelper } from '../prototypes/git-env.js';
import { openDatabase } from '../store/db.js';
import { Redactor } from '../store/redact.js';
import type { LeonToolDeps } from './tool-kit.js';
import { buildPrototypeTools } from './tools-prototypes.js';
import type { TurnOrigin } from './turn-context.js';

async function call(origin: TurnOrigin, tool: string, input: Record<string, unknown>) {
  const sent: string[] = [];
  const deps = { db: openDatabase(':memory:'), redactor: new Redactor(), turn: { current: () => origin, startedAt: () => undefined, onEnd: () => () => undefined } } as unknown as LeonToolDeps;
  const tools = buildPrototypeTools(deps, {
    drop: async (name) => void sent.push(`drop ${name}`),
    request: async (name) => {
      sent.push(`request ${name}`);
      return { state: 'pending_approval' } as never;
    },
  });
  await tools.find((candidate) => candidate.name === tool)?.handler(input, {});
  return sent;
}

test('a prototype is dropped only on Kevin\'s own typed "drop <name>", and proposed only in his turn', async () => {
  const typed = (text: string, tapped = false): TurnOrigin => ({ kind: 'kevin_telegram', messageId: 1, text, tapped });
  const cases: [TurnOrigin, string[]][] = [
    [typed('Drop gut-check.'), ['drop gut-check']],
    [typed('drop gut-check', true), []],
    [typed("don't drop gut-check"), []],
    [typed('drop other'), []],
    [{ kind: 'heartbeat' }, []],
    [{ kind: 'system' }, []],
  ];
  for (const [origin, expected] of cases) assert.deepEqual(await call(origin, 'drop_prototype', { name: 'gut-check' }), expected, JSON.stringify(origin));
  const brief = { name: 'gut-check', does: 'a', leaves_out: 'b', effort: 'c' };
  assert.deepEqual(await call({ kind: 'heartbeat' }, 'propose_prototype', brief), []);
  assert.deepEqual(await call(typed('new idea'), 'propose_prototype', brief), ['request gut-check']);
});

test('a prototype run gets the Keg credential helper and no GitHub token', () => {
  const env = buildRunEnv({
    claudeAuth: { kind: 'oauth', token: 't' },
    githubToken: undefined,
    gitCredentialHelper: prototypeCredentialHelper('gut-check'),
    kegUrl: 'http://keg',
    kegTokenFile: '/run/keg-token',
    gitIdentity: { name: 'n', email: 'e' },
    worktreeDir: '/w',
    coordHome: '/h',
    processEnv: {},
    ticket: { title: '', acceptance: '' },
  } as unknown as RunEnvInput);
  assert.equal(env['GITHUB_TOKEN'], undefined);
  const values = Object.entries(env).filter(([key]) => key.startsWith('GIT_CONFIG_VALUE_')).map(([, value]) => value);
  assert.ok(values.some((value) => value.endsWith('credential-helper.js" gut-check')));
  assert.equal(values[0], '', 'repo-planted helpers are emptied first');
});

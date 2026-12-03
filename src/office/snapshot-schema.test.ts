import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_AGENTS, MAX_PROJECTS, MAX_SNAPSHOT_BYTES, validateOfficeSnapshot } from './snapshot-schema.js';

const AT = '2026-12-03T05:00:00.000Z';

function valid(): Record<string, unknown> {
  return {
    version: 1,
    generated_at: AT,
    agents: [
      { id: 'leon', role: 'chief_of_staff', state: 'idle', project: null, since: AT },
      { id: 'coord-1', role: 'coordinator', state: 'working', project: 'overpour', since: AT },
    ],
    projects: [{ key: 'overpour', label: 'Overpour', ready: 3, running: true, last_shipped_at: null }],
    totals: { shipped_24h: 1, runs_24h: 2, triaged_24h: 3 },
  };
}

function problemsWith(change: (body: Record<string, unknown>) => void): string[] {
  const body = valid();
  change(body);
  return validateOfficeSnapshot(body);
}

function agentOf(body: Record<string, unknown>, index = 0): Record<string, unknown> {
  return (body['agents'] as Record<string, unknown>[])[index] as Record<string, unknown>;
}

function projectOf(body: Record<string, unknown>): Record<string, unknown> {
  return (body['projects'] as Record<string, unknown>[])[0] as Record<string, unknown>;
}

test('a valid snapshot has no problems', () => {
  assert.deepEqual(validateOfficeSnapshot(valid()), []);
});

test('non-objects, wrong version and bad times are refused', () => {
  assert.notDeepEqual(validateOfficeSnapshot(null), []);
  assert.notDeepEqual(validateOfficeSnapshot([]), []);
  assert.notDeepEqual(problemsWith((b) => { b['version'] = 2; }), []);
  assert.notDeepEqual(problemsWith((b) => { b['generated_at'] = '2026-12-03 05:00'; }), []);
  assert.notDeepEqual(problemsWith((b) => { b['generated_at'] = '2026-12-03T05:00:00+00:00'; }), []);
  assert.notDeepEqual(problemsWith((b) => { b['generated_at'] = '2026-13-45T25:00:00Z'; }), []);
});

test('unknown keys are refused at every level', () => {
  assert.notDeepEqual(problemsWith((b) => { b['extra'] = 1; }), []);
  assert.notDeepEqual(problemsWith((b) => { agentOf(b)['title'] = 'x'; }), []);
  assert.notDeepEqual(problemsWith((b) => { projectOf(b)['ticket'] = 'X-1'; }), []);
  assert.notDeepEqual(problemsWith((b) => { (b['totals'] as Record<string, unknown>)['other'] = 1; }), []);
});

test('missing keys are refused', () => {
  assert.notDeepEqual(problemsWith((b) => { delete b['totals']; }), []);
  assert.notDeepEqual(problemsWith((b) => { delete agentOf(b)['project']; }), []);
  assert.notDeepEqual(problemsWith((b) => { delete projectOf(b)['last_shipped_at']; }), []);
});

test('agent id, role, state, since and project rules', () => {
  for (const id of ['bob', 'coord-', 'coord-123', 'coord-x', 'coord-0', 'coord-01', 'Leon']) {
    assert.notDeepEqual(problemsWith((b) => { agentOf(b)['id'] = id; }), [], id);
  }
  assert.deepEqual(problemsWith((b) => { agentOf(b)['id'] = 'tess'; }), []);
  assert.deepEqual(problemsWith((b) => { agentOf(b)['id'] = 'coord-12'; }), []);
  assert.notDeepEqual(problemsWith((b) => { agentOf(b)['role'] = 'boss'; }), []);
  assert.notDeepEqual(problemsWith((b) => { agentOf(b)['state'] = 'asleep'; }), []);
  for (const state of ['idle', 'working', 'blocked', 'paused']) {
    assert.deepEqual(problemsWith((b) => { agentOf(b)['state'] = state; }), [], state);
  }
  assert.notDeepEqual(problemsWith((b) => { agentOf(b)['since'] = 'yesterday'; }), []);
  assert.notDeepEqual(problemsWith((b) => { agentOf(b)['project'] = undefined; }), []);
});

test('agents[].project must be null or a projects key', () => {
  assert.notDeepEqual(problemsWith((b) => { agentOf(b, 1)['project'] = 'secret-thing'; }), []);
  assert.notDeepEqual(problemsWith((b) => { b['projects'] = []; }), []);
});

test('duplicate agent ids and project keys are refused', () => {
  assert.notDeepEqual(problemsWith((b) => { agentOf(b, 1)['id'] = 'leon'; }), []);
  assert.notDeepEqual(problemsWith((b) => { b['projects'] = [projectOf(b), { ...projectOf(b) }]; }), []);
});

test('at most 12 agents and 20 projects', () => {
  const agents = (count: number): unknown[] => Array.from({ length: count }, (_, i) => ({ id: `coord-${i + 1}`, role: 'coordinator', state: 'idle', project: null, since: AT }));
  assert.deepEqual(problemsWith((b) => { b['agents'] = agents(MAX_AGENTS); }), []);
  assert.notDeepEqual(problemsWith((b) => { b['agents'] = agents(MAX_AGENTS + 1); }), []);
  const projects = (count: number): unknown[] => Array.from({ length: count }, (_, i) => ({ key: `proj-${i}`, label: 'P', ready: 0, running: false, last_shipped_at: null }));
  assert.deepEqual(problemsWith((b) => { b['agents'] = []; b['projects'] = projects(MAX_PROJECTS); }), []);
  assert.notDeepEqual(problemsWith((b) => { b['agents'] = []; b['projects'] = projects(MAX_PROJECTS + 1); }), []);
});

test('project key, label, ready, running and last_shipped_at rules', () => {
  for (const key of ['a', 'UPPER', 'has space', 'dot.ted', 'x'.repeat(41)]) {
    assert.notDeepEqual(problemsWith((b) => { b['agents'] = []; projectOf(b)['key'] = key; }), [], key);
  }
  assert.deepEqual(problemsWith((b) => { b['agents'] = []; projectOf(b)['key'] = 'x'.repeat(40); }), []);
  for (const label of ['', 'x'.repeat(41), 'Bad_Label', 'Tab\tLabel', 'Ünï']) {
    assert.notDeepEqual(problemsWith((b) => { projectOf(b)['label'] = label; }), [], label);
  }
  assert.deepEqual(problemsWith((b) => { projectOf(b)['label'] = 'Kgeng.dev 2-b'; }), []);
  assert.notDeepEqual(problemsWith((b) => { projectOf(b)['ready'] = 1000; }), []);
  assert.notDeepEqual(problemsWith((b) => { projectOf(b)['ready'] = -1; }), []);
  assert.notDeepEqual(problemsWith((b) => { projectOf(b)['ready'] = 1.5; }), []);
  assert.deepEqual(problemsWith((b) => { projectOf(b)['ready'] = 999; }), []);
  assert.notDeepEqual(problemsWith((b) => { projectOf(b)['running'] = 'yes'; }), []);
  assert.notDeepEqual(problemsWith((b) => { projectOf(b)['last_shipped_at'] = 'soon'; }), []);
  assert.deepEqual(problemsWith((b) => { projectOf(b)['last_shipped_at'] = AT; }), []);
});

test('totals are integers from 0 to 9999', () => {
  const totals = (b: Record<string, unknown>): Record<string, unknown> => b['totals'] as Record<string, unknown>;
  for (const key of ['shipped_24h', 'runs_24h', 'triaged_24h']) {
    assert.notDeepEqual(problemsWith((b) => { totals(b)[key] = 10000; }), [], key);
    assert.notDeepEqual(problemsWith((b) => { totals(b)[key] = -1; }), [], key);
    assert.notDeepEqual(problemsWith((b) => { totals(b)[key] = 0.5; }), [], key);
    assert.notDeepEqual(problemsWith((b) => { totals(b)[key] = '3'; }), [], key);
    assert.deepEqual(problemsWith((b) => { totals(b)[key] = 9999; }), [], key);
  }
});

test('problem messages never repeat the offending value', () => {
  const problems = problemsWith((b) => { agentOf(b, 1)['project'] = 'SECRET-PROJECT-NAME'; projectOf(b)['label'] = 'Leaky <label>'; });
  assert.ok(problems.length > 0);
  assert.ok(!problems.join(' ').includes('SECRET-PROJECT-NAME'));
  assert.ok(!problems.join(' ').includes('Leaky'));
});

test('the largest valid snapshot stays under the site\'s 16 KB limit', () => {
  const body = valid();
  body['agents'] = Array.from({ length: MAX_AGENTS }, (_, i) => ({ id: `coord-${i + 1}`, role: 'coordinator', state: 'working', project: 'p'.repeat(40), since: AT }));
  body['projects'] = Array.from({ length: MAX_PROJECTS }, (_, i) => ({ key: `${'p'.repeat(38)}${String(i).padStart(2, '0')}`, label: 'L'.repeat(40), ready: 999, running: true, last_shipped_at: AT }));
  body['agents'] = (body['agents'] as Record<string, unknown>[]).map((agent) => ({ ...agent, project: null }));
  assert.deepEqual(validateOfficeSnapshot(body), []);
  assert.ok(Buffer.byteLength(JSON.stringify(body)) < MAX_SNAPSHOT_BYTES);
});

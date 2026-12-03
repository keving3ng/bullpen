import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allElements, asFake, installFakeDocument } from '../testing/fake-dom.js';
import { initialOfficeState, reduceAll } from './state.js';
import { describeAgent, NO_WEBGL_TEXT, renderOfficeSummary } from './summary.js';

const HOSTILE = '<img src=x onerror=alert(1)>';
const TS = '2026-12-03T10:00:00.000Z';

installFakeDocument();

test('ui escapes untrusted text in the office tooltip and its no-WebGL summary', () => {
  const state = reduceAll(initialOfficeState(), [
    { id: 1, ts: TS, actor: 'bullpen', kind: 'dispatch', project: HOSTILE, ticket: HOSTILE, payload: { runId: 'r' } },
    { id: 2, ts: TS, actor: 'heartbeat', kind: 'heartbeat', project: '', ticket: '', payload: { ready: 2 } },
  ]);
  const coordinator = state.agents.find((agent) => agent.role === 'coordinator');
  assert.ok(coordinator !== undefined);
  assert.ok(describeAgent(coordinator, state, Date.parse(TS)).includes(HOSTILE));
  const summary = asFake(renderOfficeSummary(state, Date.parse(TS)));
  assert.ok(summary.textContent.includes(NO_WEBGL_TEXT));
  assert.ok(summary.textContent.includes('Ready queue: 2.'));
  assert.ok(summary.textContent.includes(`${HOSTILE} coordinator, ${HOSTILE}`));
  const tags = allElements(summary).map((element) => element.tagName);
  assert.deepEqual([...new Set(tags)].sort(), ['DIV', 'LI', 'P', 'UL']);
});

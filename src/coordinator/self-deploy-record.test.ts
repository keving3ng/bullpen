import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSelfDeploy, SELF_DEPLOY_APPROVAL_LIMIT_MS, SELF_DEPLOY_OVERALL_LIMIT_MS } from './self-deploy-record.js';
import type { SelfDeployFacts } from './self-deploy-record.js';
import type { SelfDeployStatus } from '../selfdeploy/submit.js';

const SHA = 'e'.repeat(40);
const T0 = Date.parse('2026-12-01T00:00:00Z');
const HOUR_MS = 60 * 60 * 1000;
const FACTS: SelfDeployFacts = { ticket: 'BULLPEN-31', startedAtMs: T0, commitSha: SHA, sinceMs: T0, parkedAtMs: undefined };

function view(state: string): SelfDeployStatus {
  return {
    id: 'd'.repeat(32), state, workbench_task_id: 'BULLPEN-31', commit_sha: SHA, created_at: T0 + 1,
    release_id: null, watch_result: null, watch_reason: null, error: null, code: null,
  };
}

test('pending_approval parks once, waits up to 7 days, then blocks', () => {
  assert.equal(evaluateSelfDeploy(view('pending_approval'), FACTS, T0).kind, 'park');
  const parked = { ...FACTS, sinceMs: undefined, parkedAtMs: T0 + HOUR_MS };
  assert.deepEqual(evaluateSelfDeploy(view('pending_approval'), parked, T0 + 30 * HOUR_MS), { kind: 'wait', restartClock: false });
  const late = evaluateSelfDeploy(view('pending_approval'), parked, T0 + HOUR_MS + SELF_DEPLOY_APPROVAL_LIMIT_MS);
  assert.ok(late.kind === 'finish' && late.decision.kind === 'blocked' && late.decision.reason === 'self-deploy approval not given in 7 days');
});

test('after a park the next in-progress view restarts the 2 h clock; past 2 h after that it blocks', () => {
  const parked = { ...FACTS, sinceMs: undefined, parkedAtMs: T0 + HOUR_MS };
  assert.deepEqual(evaluateSelfDeploy(view('deploying'), parked, T0 + 30 * HOUR_MS), { kind: 'wait', restartClock: true });
  const restarted = { ...parked, sinceMs: T0 + 30 * HOUR_MS };
  assert.equal(evaluateSelfDeploy(view('watching'), restarted, T0 + 30 * HOUR_MS + HOUR_MS).kind, 'wait');
  assert.equal(evaluateSelfDeploy(view('watching'), restarted, T0 + 30 * HOUR_MS + SELF_DEPLOY_OVERALL_LIMIT_MS).kind, 'finish');
});

test('a view with no created_at is not this run\'s', () => {
  const step = evaluateSelfDeploy({ ...view('succeeded'), created_at: null }, FACTS, T0);
  assert.equal(step.kind, 'finish');
  assert.ok(step.kind === 'finish' && step.decision.kind === 'blocked');
});

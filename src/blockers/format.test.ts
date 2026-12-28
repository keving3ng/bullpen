import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentWaitBlocker, kevinQuestionBody } from './format.js';

const QUESTION = {
  what: 'Rotate the Cloudflare token', why: 'It was printed in a log', recommendation: 'Rotate now',
  kind: 'access_or_login' as const, options: ['Rotate now', 'Wait'],
};

test('a question to Kevin is filed with its kind, options as labels, and the claim that files it', () => {
  assert.deepEqual(kevinQuestionBody('BULLPEN-7', QUESTION, 'claim-x'), {
    task_id: 'BULLPEN-7', claim_token: 'claim-x', what: QUESTION.what, why: QUESTION.why,
    recommendation: QUESTION.recommendation, kind: 'access_or_login',
    options: [{ label: 'Rotate now', effect: 'refuse' }, { label: 'Wait', effect: 'refuse' }],
  });
});

test('an agent-owned wait names a check time or a task; a wait with neither is refused', () => {
  const base = { cause: 'resource', reason: 'failed 3 times', action: 'Waits for a recheck' };
  assert.deepEqual(agentWaitBlocker({ ...base, checkAfter: 1_000 }), {
    cause: 'resource', reason: 'failed 3 times', check_after: 1_000, resolution: { owner: 'agent', action: 'Waits for a recheck' },
  });
  assert.deepEqual(agentWaitBlocker({ ...base, taskId: 'BULLPEN-62' }), {
    cause: 'resource', reason: 'failed 3 times', resolution: { owner: 'agent', action: 'Waits for a recheck', task_id: 'BULLPEN-62' },
  });
  assert.throws(() => agentWaitBlocker(base), /needs a check time or a task/);
});

test('BENCH-309: only an option named as going ahead is sent as proceeding, and every other one as refusing', () => {
  const body = kevinQuestionBody('BULLPEN-7', { ...QUESTION, options: ['Steps done', 'Not now'], proceeds: ['Steps done'] }, 'claim-x');
  assert.deepEqual(body['options'], [{ label: 'Steps done', effect: 'proceed' }, { label: 'Not now', effect: 'refuse' }]);
});

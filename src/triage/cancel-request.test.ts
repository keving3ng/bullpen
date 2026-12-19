import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchComment, WorkbenchTaskDetail } from '../clients/workbench.js';
import { hasCancelRequest } from './cancel-request.js';

const TICKET = { id: 'POUR-1', createdBy: 'pour-agent' } as unknown as WorkbenchTaskDetail;
const TRUSTED = ['human'];

function comment(body: string, actor = 'human'): WorkbenchComment {
  return { actor, body };
}

test('BULLPEN-231: a comment that asks for a cancel counts; bug-report wording does not', () => {
  const cases: Array<[string, boolean]> = [
    ['please cancel this', true],
    ['this should be cancelled', true],
    ['this is cancelled now', true],
    ['cancel', true],
    ['the connection is dropped on retry', false],
    ['the timer is stopped after the first tick', false],
    ['the socket is closed too early', false],
    ["don't cancel this one", false],
    ['stop it from retrying', false],
    ['please stop working on this', true],
    ['cancel this ticket', true],
  ];
  for (const [body, expected] of cases) {
    assert.equal(hasCancelRequest([comment(body)], TICKET, TRUSTED), expected, body);
  }
});

test('BULLPEN-231: a cancel request from an untrusted commenter does not keep a ticket out of triage', () => {
  assert.equal(hasCancelRequest([comment('please cancel this', 'outside-user')], TICKET, TRUSTED), false);
  assert.equal(hasCancelRequest([comment('please cancel this', 'pour-agent')], TICKET, TRUSTED), true, 'the ticket author');
});

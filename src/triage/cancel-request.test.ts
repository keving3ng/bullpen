import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchComment } from '../clients/workbench.js';
import { hasCancelRequest } from './cancel-request.js';

function comment(body: string): WorkbenchComment {
  return { id: 'c1', body, author: 'kevin', createdAt: 0 } as unknown as WorkbenchComment;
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
    assert.equal(hasCancelRequest([comment(body)]), expected, body);
  }
});

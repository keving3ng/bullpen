import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_TITLE_LENGTH, namedList, plainBlocker, tickets, workName } from './plain-words.js';

test('raw blocker reasons become short plain phrases', () => {
  const cases: Array<[string, string, boolean]> = [
    ["self-deploy waiting for Kevin's approval (keg-stamper): abc", 'waiting for your deploy approval in keg-stamper', true],
    ['self-deploy failed: the reviewer blocked the change', 'the reviewer turned the change down', false],
    ['self-deploy failed: Keg refused (self_deploy_frozen)', 'held by a deploy freeze', false],
    ['Keg state failed, code stale_base', 'main moved on before it could deploy', false],
    ['npm test failed: 3 failing', 'tests failing', false],
    ['tests failing in CI', 'tests failing', false],
    ['coordinator produced no valid result', 'ended without reporting back', false],
    ["Bullpen could not start the coordinator: ENOENT", 'could not get started', false],
    ["Bullpen's self-check stopped retrying: stalled", 'kept failing, so the self-check stopped retrying', false],
    ['run timed out after 45 min', 'ran out of time', false],
    ['keg job queued', 'waiting on Keg', false],
    ['something odd happened', 'blocked (details in Workbench)', false],
  ];
  for (const [reason, phrase, needsKevin] of cases) assert.deepEqual(plainBlocker(reason), { phrase, needsKevin }, reason);
});

test('a user_input blocker always waits on Kevin', () => {
  assert.deepEqual(plainBlocker('tests failing, pick a fix', 'user_input'), { phrase: 'waiting for your input (details in Workbench)', needsKevin: true });
  assert.equal(plainBlocker("waiting for Kevin's approval", 'user_input').phrase, 'waiting for your deploy approval in keg-stamper');
  assert.equal(plainBlocker('tests failing', 'verification').needsKevin, false);
});

test('titles are flattened and shortened, keeping their case', () => {
  assert.equal(workName('Fix login.'), 'Fix login');
  assert.equal(workName('Use "A"\nnow'), "Use 'A' now");
  assert.equal(workName('x'.repeat(100)).length, MAX_TITLE_LENGTH);
});

test('lists read naturally and count what is not named', () => {
  assert.equal(namedList(['a']), 'a');
  assert.equal(namedList(['a', 'b']), 'a and b');
  assert.equal(namedList(['a', 'b', 'c']), 'a, b and c');
  assert.equal(namedList(['a', 'b', 'c', 'd', 'e']), 'a, b, c and 2 more');
  assert.equal(namedList(['a'], 2), 'a and 2 more');
  assert.equal(namedList([], 2), '2 tickets');
  assert.equal(tickets(1), '1 ticket');
});

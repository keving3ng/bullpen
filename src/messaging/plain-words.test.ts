import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_TITLE_LENGTH, namedList, plainBlocker, tickets, workName } from './plain-words.js';

test('raw blocker reasons become short plain phrases, and never wait on Kevin by their text alone', () => {
  const cases: Array<[string, string]> = [
    ["Workbench needs a separate Manta release for abc. Kevin's standing approval of 22 Dec 2026 covers it", 'waiting for a Workbench release'],
    ["self-deploy waiting for Kevin's approval (keg-stamper): abc", 'waiting for an approval (details in Workbench)'],
    ['self-deploy failed: the reviewer blocked the change', 'the reviewer turned the change down'],
    ['self-deploy failed: Keg refused (self_deploy_frozen)', 'held by a deploy freeze'],
    ['Keg state failed, code stale_base', 'main moved on before it could deploy'],
    ['npm test failed: 3 failing', 'tests failing'],
    ['tests failing in CI', 'tests failing'],
    ['BULLPEN-705: all tests passed, waiting on Keg', 'waiting on Keg'],
    ['BULLPEN-705: tests passed, build failed', 'build failing'],
    ['BULLPEN-705: 0 tests failed; waiting on Keg', 'waiting on Keg'],
    ['BULLPEN-705: npm test exited with code 1', 'tests failing'],
    ['coordinator produced no valid result', 'ended without reporting back'],
    ['Bullpen could not start the coordinator: ENOENT', 'could not get started'],
    ["Bullpen's self-check stopped retrying: stalled", 'kept failing, so the self-check stopped retrying'],
    ['run timed out after 45 min', 'ran out of time'],
    ['keg job queued', 'waiting on Keg'],
    ['Needs Kevin to decide', 'waiting on a decision (details in Workbench)'],
    ['something odd happened', 'blocked (details in Workbench)'],
  ];
  for (const [reason, phrase] of cases) assert.deepEqual(plainBlocker(reason), { phrase, needsKevin: false }, reason);
});

test('only the (gated) user_input cause waits on Kevin', () => {
  assert.deepEqual(plainBlocker('tests failing, pick a fix', 'user_input'), { phrase: 'waiting for your input (details in Workbench)', needsKevin: true });
  assert.deepEqual(plainBlocker("waiting for Kevin's approval", 'user_input'), { phrase: 'waiting for your approval (details in Workbench)', needsKevin: true });
  assert.equal(plainBlocker('tests failing', 'verification').needsKevin, false);
  assert.deepEqual(plainBlocker('the reviewer withheld approval'), { phrase: 'the reviewer turned the change down', needsKevin: false });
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

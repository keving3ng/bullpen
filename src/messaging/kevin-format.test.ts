import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dailyBrief, oneLine, releaseApproval, singleQuestion } from './kevin-format.js';

const APPROVED_EXAMPLE = {
  change: 'releases no longer get stuck behind new work, and only words you type can approve things',
  loosens: 'tickets you approved by name start without another tap until Christmas',
  recommendation: 'approving',
  fullList: 'https://example.test/full-list',
};

test('the release approval example renders as approved, at most three lines', () => {
  assert.equal(releaseApproval(APPROVED_EXAMPLE), [
    'Bullpen update ready: releases no longer get stuck behind new work, and only words you type can approve things',
    'Loosens: tickets you approved by name start without another tap until Christmas',
    'I recommend approving [Full list](https://example.test/full-list)',
  ].join('\n'));
});

test('a release approval with nothing looser has no Loosens line, and never more than three lines', () => {
  const text = releaseApproval({ ...APPROVED_EXAMPLE, loosens: '' });
  assert.equal(text.includes('Loosens'), false, 'no Loosens line when nothing gets looser');
  assert.ok(text.split('\n').length <= 3);
});

test('a line break inside any input cannot add a line to a release approval', () => {
  const text = releaseApproval({ ...APPROVED_EXAMPLE, change: 'one\ntwo\nthree\nfour', loosens: 'a\nb' });
  assert.ok(text.split('\n').length <= 3, text);
});

test('the question example renders with the recommendation after the question, one line each', () => {
  assert.equal(
    singleQuestion({ question: 'When you force a release, should running jobs be stopped?', recommended: "waiting, because a stop can't be undone" }),
    "When you force a release, should running jobs be stopped?\nI recommend waiting, because a stop can't be undone.",
  );
});

test('the daily brief example renders in at most five lines with no bare ticket numbers', () => {
  const text = dailyBrief({
    finished: '57 tickets finished, mostly in Overpour and Workbench',
    problem: 'one Bullpen release failed. It is being fixed, nothing for you to do',
    waitingForYou: 1,
    next: 'the question',
  });
  assert.equal(text, [
    'Yesterday: 57 tickets finished, mostly in Overpour and Workbench.',
    'Problem: one Bullpen release failed. It is being fixed, nothing for you to do',
    "Waiting for you: 1 question. It's next.",
  ].join('\n'));
  assert.ok(!/[A-Z]+-\d+/.test(text ?? ''), 'no ticket numbers');
});

test('a brief with nothing worth saying is not sent at all', () => {
  assert.equal(dailyBrief({ finished: '0 tickets', waitingForYou: 0 }), undefined);
});

test('oneLine flattens and caps any text', () => {
  assert.equal(oneLine('a \n b\u2028c'), 'a b c');
  assert.ok(oneLine('x'.repeat(500)).length <= 200);
});

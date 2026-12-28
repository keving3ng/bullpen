import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dailyBrief, oneLine, releaseApproval, untrustedRecommendation, singleQuestion } from './kevin-format.js';

const APPROVED_EXAMPLE = {
  change: 'releases no longer get stuck behind new work, and only words you type can approve things',
  why: 'tickets you approved by name start without another tap until Christmas',
  recommendation: 'approving',
  fullList: 'https://example.test/full-list',
  approveIn: '@Bot',
};

test('the release approval example renders as approved, at most three lines', () => {
  assert.equal(releaseApproval(APPROVED_EXAMPLE), [
    'Bullpen update ready: releases no longer get stuck behind new work, and only words you type can approve things',
    'Why it needs you, from the AI release review: tickets you approved by name start without another tap until Christmas',
    'I recommend approving Full list and approve in @Bot: https://example.test/full-list',
  ].join('\n'));
});

test('a release approval with nothing looser has no Why it needs you line, and never more than three lines', () => {
  const text = releaseApproval({ ...APPROVED_EXAMPLE, why: '' });
  assert.equal(text.includes('Why it needs you'), false, 'no Why it needs you line when nothing gets looser');
  assert.ok(text.split('\n').length <= 3);
});

test('a line break inside any input cannot add a line to a release approval', () => {
  const text = releaseApproval({ ...APPROVED_EXAMPLE, change: 'one\ntwo\nthree\nfour', why: 'a\nb' });
  assert.ok(text.split('\n').length <= 3, text);
});

test('the question example renders with the recommendation after the question, one line each', () => {
  assert.equal(
    singleQuestion({ question: 'When you force a release, should running jobs be stopped?', option: 'waiting', reason: "A stop can't be undone." }),
    "When you force a release, should running jobs be stopped?\nI recommend waiting. A stop can't be undone.",
  );
});

test('the daily brief example renders in at most five lines with no bare ticket numbers', () => {
  const text = dailyBrief({
    finished: '57 tickets finished, mostly in Overpour and Workbench',
    problem: 'one Bullpen release failed. It is being fixed, nothing for you to do',
    otherActions: 0,
    questions: 1,
    questionsFollow: true,
  });
  assert.equal(text, [
    'Yesterday: 57 tickets finished, mostly in Overpour and Workbench.',
    'Problem: one Bullpen release failed. It is being fixed, nothing for you to do',
    "Waiting for you: 1 question. It's next.",
  ].join('\n'));
  assert.ok(!/[A-Z]+-\d+/.test(text), 'no ticket numbers');
});

test('the brief names the first thing only Kevin can do, then counts the rest', () => {
  assert.equal(
    dailyBrief({ finished: 'nothing finished', firstAction: 'a Keg token for overpour', otherActions: 2, questions: 1, questionsFollow: true }),
    'Yesterday: nothing finished.\nWaiting for you: a Keg token for overpour, 2 other things, and 1 question.',
  );
});

test('double quotes and line breaks in a question cannot break out of its line', () => {
  assert.equal(singleQuestion({ question: 'Use "A"\nor B?', option: 'A', reason: 'Because.' }), "Use 'A' or B?\nI recommend A. Because.");
});

test('a question longer than a normal line is never cut short', () => {
  const question = `${'word '.repeat(70)}end?`;
  assert.ok(singleQuestion({ question, option: 'Yes', reason: 'Because.' }).startsWith(question));
});

test('oneLine flattens and caps any text', () => {
  assert.equal(oneLine('a \n b\u2028c'), 'a b c');
  assert.ok(oneLine('x'.repeat(500)).length <= 200);
});

test('a long list of untrusted tickets never cuts off the warning or hides how many there are', () => {
  const ids = Array.from({ length: 15 }, (_, index) => `BULLPEN-${100 + index}`);
  const text = releaseApproval({ change: 'x', recommendation: untrustedRecommendation(ids, '@Bot'), fullList: 'https://example.test/l', approveIn: '@Bot' });
  assert.ok(text.includes('checking 15 tickets not filed by a trusted creator in @Bot first'), text);
  assert.ok(text.includes('and 10 more.'), text);
});

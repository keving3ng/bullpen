import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoAnswerRefusal } from './auto-answer.js';
import type { AutoAnswerRequest } from './auto-answer.js';

const ROUTINE: AutoAnswerRequest = { question: 'Which label for the new gym?', options: ['Keep it', 'Rename it'], recommended: 'Keep it', routine: true, ticket: undefined };

test('BULLPEN_AUTO_ANSWER: a routine, ticketless, non-sensitive question with a recommendation is answered', () => {
  assert.equal(autoAnswerRefusal(true, ROUTINE), undefined);
});

test('BULLPEN_AUTO_ANSWER: each reason it goes to Kevin instead', () => {
  const cases: Array<[string, boolean, Partial<AutoAnswerRequest>, string]> = [
    ['off', false, {}, 'auto-answer is off'],
    ['not marked routine', true, { routine: false }, 'not marked routine'],
    ['a ticket question', true, { ticket: 'BULLPEN-1' }, 'a ticket question records Kevin\'s answer on the ticket, so it is asked'],
    ['no recommendation', true, { recommended: undefined }, 'no recommended option among the choices'],
    ['recommendation not a choice', true, { recommended: 'Other' }, 'no recommended option among the choices'],
    ['money in the question', true, { question: 'Pay the invoice for the gym?' }, 'it touches money, security, access, or anything public or hard to undo'],
    ['access in an option', true, { options: ['Grant access', 'Hold'], recommended: 'Hold' }, 'it touches money, security, access, or anything public or hard to undo'],
    ['a release', true, { question: 'Release the build now?' }, 'it touches money, security, access, or anything public or hard to undo'],
  ];
  for (const [name, enabled, change, reason] of cases) {
    assert.equal(autoAnswerRefusal(enabled, { ...ROUTINE, ...change }), reason, name);
  }
});

test('BULLPEN_AUTO_ANSWER (review): inflected forms of a sensitive word still send the question to Kevin', () => {
  for (const question of ['Keys to the gym?', 'Rotate the credentials?', 'Share the secrets?', 'Two payments due?', 'Is the file deleting now?', 'Was it published?', 'Forward these emails?', 'Sent the reply yet?']) {
    assert.equal(autoAnswerRefusal(true, { ...ROUTINE, question }), 'it touches money, security, access, or anything public or hard to undo', question);
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../store/db.js';
import { appendEvent } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { answeredAsk, sameOptions, settledTicketRefusal } from './repeat-ask.js';
import type { AskedTicket } from './repeat-ask.js';

const TICKET = 'POUR-1';
const QUESTION = 'Release the stuck changes together?';
const DECISION = 'release together';
const OPTIONS = ['All together', 'One at a time'];
const CURRENT: AskedTicket = { ticket: TICKET, fingerprint: 'fp-1', blockerReason: QUESTION };

function askEvent(db: DatabaseSync, options: readonly string[], question = QUESTION): number {
  return appendEvent(db, new Redactor(), {
    actor: 'leon', kind: 'ask', ticket: TICKET,
    payload: { question, options, decision: DECISION, fingerprint: CURRENT.fingerprint, blockerReason: CURRENT.blockerReason },
  });
}

function answerEvent(db: DatabaseSync, askId: number, result: string, answer: string): void {
  appendEvent(db, new Redactor(), {
    actor: 'kevin', kind: 'ticket_decision', ticket: TICKET,
    payload: { askEventId: askId, ticket: TICKET, source: 'typed', answer, result },
  });
}

function sameTopic(asked: Record<string, unknown>): boolean {
  return asked['decision'] === DECISION;
}

function sameQuestionAs(offered: readonly string[]): (asked: Record<string, unknown>) => boolean {
  return (asked) => asked['question'] === QUESTION && sameOptions(asked['options'], offered);
}

test('BULLPEN-200: Kevin\'s ready answer to the same question, options and ticket state is reused', () => {
  const db = openDatabase(':memory:');
  answerEvent(db, askEvent(db, OPTIONS), 'ready', 'All together');
  const earlier = answeredAsk(db, new Date(), CURRENT, sameTopic, sameQuestionAs(OPTIONS));
  assert.equal(earlier?.answer, 'All together');
});

test('BULLPEN-200: a newer answer on the same decision that did not leave the ticket Ready replaces an older ready one', () => {
  const db = openDatabase(':memory:');
  answerEvent(db, askEvent(db, OPTIONS), 'ready', 'All together');
  answerEvent(db, askEvent(db, OPTIONS), 'recorded', 'One at a time');
  assert.equal(answeredAsk(db, new Date(), CURRENT, sameTopic, sameQuestionAs(OPTIONS)), undefined);
});

test('BULLPEN-200: a newer answer to another question on the same decision replaces an older ready one', () => {
  const db = openDatabase(':memory:');
  answerEvent(db, askEvent(db, OPTIONS), 'ready', 'All together');
  answerEvent(db, askEvent(db, OPTIONS, 'Release one by one?'), 'ready', 'One at a time');
  assert.equal(answeredAsk(db, new Date(), CURRENT, sameTopic, sameQuestionAs(OPTIONS)), undefined);
});

const OPTION_CASES = [
  { name: 'the same options', offered: OPTIONS, reused: true },
  { name: 'an extra option offered now', offered: [...OPTIONS, 'Cancel the ticket'], reused: false },
  { name: 'the same options in another order', offered: [...OPTIONS].reverse(), reused: false },
  { name: 'an option reworded', offered: ['All together now', 'One at a time'], reused: false },
];

test('BULLPEN-200: an answer is reused only when the offered options are exactly the stored ones', () => {
  for (const reuse of OPTION_CASES) {
    const db = openDatabase(':memory:');
    answerEvent(db, askEvent(db, OPTIONS), 'ready', 'All together');
    const earlier = answeredAsk(db, new Date(), CURRENT, sameTopic, sameQuestionAs(reuse.offered));
    assert.equal(earlier !== undefined, reuse.reused, reuse.name);
  }
});

test('BULLPEN-200: an answer folded into the ticket is reused for the ticket as Bullpen wrote it, and for nothing else', () => {
  const db = openDatabase(':memory:');
  const askId = askEvent(db, OPTIONS);
  appendEvent(db, new Redactor(), {
    actor: 'kevin', kind: 'ticket_decision', ticket: TICKET,
    payload: { askEventId: askId, ticket: TICKET, source: 'typed', answer: 'All together', result: 'ready', foldedFingerprint: 'fp-folded' },
  });
  const asWritten = { ...CURRENT, fingerprint: 'fp-folded' };
  const edited = { ...CURRENT, fingerprint: 'fp-edited-by-a-person' };
  assert.equal(answeredAsk(db, new Date(), asWritten, sameTopic, sameQuestionAs(OPTIONS))?.answer, 'All together');
  assert.equal(answeredAsk(db, new Date(), edited, sameTopic, sameQuestionAs(OPTIONS)), undefined);
});

const REFUSAL_CASES = [
  { category: 'money_or_player_data', capped: false },
  { category: 'deleting_data', capped: false },
  { category: 'first_time_public', capped: false },
  { category: 'product_direction', capped: true },
];

test('BULLPEN-503: after two answers, a never-capped question is told how to ask again, and only a capped one is told it never will be', () => {
  const db = openDatabase(':memory:');
  answerEvent(db, askEvent(db, OPTIONS), 'ready', 'All together');
  answerEvent(db, askEvent(db, OPTIONS), 'ready', 'All together');
  for (const { category, capped } of REFUSAL_CASES) {
    const refusal = settledTicketRefusal(db, new Date(), TICKET, undefined, category) ?? '';
    assert.match(refusal, /^not sent: /, category);
    assert.equal(refusal.includes('He is not asked about'), capped, category);
    assert.equal(refusal.includes('call again with new_since_his_answer'), !capped, category);
  }
});

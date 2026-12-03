import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHOICES_IN_TEXT_REFUSAL, resolveAskOptions } from './ask-options.js';

/** Leon's real asks from 2026-12-03, all sent with options: []. */
const LISTED = "vivisualizer has 8 Ready tickets and nothing has started since 04:04. Should I start them now under #0? Options: 1) Start all 8 now  2) Start one at a time  3) Wait for tonight's 23:00 kickoff";
const ALTERNATIVES = 'You said "that\'s fine" about the 8 Ready vivisualizer tickets. Does that mean start them all now, start them one at a time, or wait for tonight\'s 23:00 kickoff?';
const YES_NO = 'Should the existing 23:00 overnight kickoff be paused now that the 3:30 AM EST one is proposed?';
const YES_NO_AFTER_CONTEXT = "I can't schedule a one-off job, only daily ones. Tonight's 23:00 Toronto kickoff will start the 8 vivisualizer tickets unless I pause it, and I can't turn it back on once paused. Should I pause it?";

test("choices written into the question are refused, with Leon's real examples", () => {
  assert.deepEqual(resolveAskOptions(LISTED, []), { ok: false, reason: CHOICES_IN_TEXT_REFUSAL });
  assert.deepEqual(resolveAskOptions(ALTERNATIVES, undefined), { ok: false, reason: CHOICES_IN_TEXT_REFUSAL });
  assert.deepEqual(resolveAskOptions('Pick one:\n- Ship it\n- Hold', []), { ok: false, reason: CHOICES_IN_TEXT_REFUSAL });
});

test('yes/no questions get Yes/No buttons, also after a context sentence', () => {
  assert.deepEqual(resolveAskOptions(YES_NO, []), { ok: true, options: ['Yes', 'No'] });
  assert.deepEqual(resolveAskOptions(YES_NO_AFTER_CONTEXT, undefined), { ok: true, options: ['Yes', 'No'] });
  assert.deepEqual(resolveAskOptions('Should I ship it or not?', []), { ok: true, options: ['Yes', 'No'] });
});

test("Leon's own options win, and an open question is sent without buttons", () => {
  assert.deepEqual(resolveAskOptions(ALTERNATIVES, ['Start all 8', 'One at a time', 'Wait for 23:00']), { ok: true, options: ['Start all 8', 'One at a time', 'Wait for 23:00'] });
  assert.deepEqual(resolveAskOptions('What slug should the post use?', []), { ok: true, options: [] });
});

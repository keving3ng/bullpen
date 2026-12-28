import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_CALLBACK_DATA_BYTES } from '../telegram.js';
import { parseTriageTap, triageButtons } from './triage-buttons.js';

test('one button per option, labelled with the ticket id, data naming the triage event and option', () => {
  const buttons = triageButtons({ eventId: 123456789012, ticket: 'POUR-9', question: 'q', options: ['Work it', 'Cancel it'], provenance: true, version: 3, recommended: { option: 'Work it', reason: 'r' } });
  assert.deepEqual(buttons, [
    { label: 'POUR-9: Work it (recommended)', data: 'triage:123456789012:0' },
    { label: 'POUR-9: Cancel it', data: 'triage:123456789012:1' },
  ]);
  for (const button of buttons) assert.ok(Buffer.byteLength(button.data) < MAX_CALLBACK_DATA_BYTES);
});

test('parseTriageTap accepts only the exact code-built shape', () => {
  assert.deepEqual(parseTriageTap('triage:5:1'), { eventId: 5, optionIndex: 1 });
  for (const data of ['ask:5:1', 'triage:5', 'triage:x:1', 'triage:5:1:2', ' triage:5:1', 'approve:5']) assert.equal(parseTriageTap(data), undefined, data);
});

test('BULLPEN-455: a long recommended option keeps its mark on the button', () => {
  const option = 'Rebuild the whole importer around a streaming parser and keep the old one';
  const [button] = triageButtons({ eventId: 1, ticket: 'POUR-9', question: 'q', options: [option], provenance: false, version: 3, recommended: { option, reason: 'r' } });
  assert.match(button?.label ?? '', /^POUR-9: Rebuild.*… \(recommended\)$/);
  assert.equal(button?.label.length, 60);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unknownTicketNotice } from './unknown-notice.js';

const HEAD = 'a1b2c3d4e5f67890abcdef1234567890abcdef12';

test('BULLPEN-302: the refusal names the missing ticket and only the commits that name it, with the way out', () => {
  const text = unknownTicketNotice({
    head: HEAD,
    unknown: ['BULLPEN-297'],
    commits: [
      { sha: '63a673e0aaaa1111bbbb2222cccc3333dddd4444', subject: 'BULLPEN-297: add the relay' },
      { sha: 'e78a775ffff00000111122223333444455556666', subject: 'BULLPEN-290: unrelated change' },
    ],
  });
  assert.match(text, /BULLPEN-297, which Workbench does not have/);
  assert.match(text, /^  BULLPEN-297: add the relay$/m);
  assert.doesNotMatch(text, /63a673e0/);
  assert.doesNotMatch(text, /BULLPEN-290/);
  assert.match(text, /Create or fix BULLPEN-297 in Workbench/);
});

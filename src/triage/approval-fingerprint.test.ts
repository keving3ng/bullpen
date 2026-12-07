import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ticketFingerprint } from './approval.js';

test('the fingerprint matches the vector shared with Keg (INFRA-91), non-ASCII and control characters included', () => {
  const ticket = {
    title: 'Café ☕ “start” 日本語',
    description: 'Line 1\nTab\t"quoted" \\ back / 😀 end\u007f\u0001',
    acceptance: '– done é (é)',
  };
  assert.equal(ticketFingerprint(ticket), '7e2365df1ae7724a487bdc019c58888c6485669e1931ae767d28cb6e4be47829');
});

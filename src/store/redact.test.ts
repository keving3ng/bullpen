import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Redactor } from './redact.js';

test('Redactor replaces registered values', () => {
  const redactor = new Redactor();
  redactor.register('s3cr3t-value-123');
  assert.equal(redactor.redact('a s3cr3t-value-123 b s3cr3t-value-123'), 'a [redacted] b [redacted]');
});

test('Redactor ignores values shorter than 8', () => {
  const redactor = new Redactor();
  redactor.register('short');
  assert.equal(redactor.redact('this is short text'), 'this is short text');
});

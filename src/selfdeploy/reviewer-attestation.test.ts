import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signAttestation } from './reviewer-attestation.js';

test('INFRA-424: the attestation matches the signature Manta computes for the same values', () => {
  const attestation = signAttestation('00ff'.repeat(16), { commitSha: 'a'.repeat(40), verdict: 'minor_only' }, 1_796_900_000);
  assert.deepEqual(attestation, { verdict: 'minor_only', signed_at: 1_796_900_000, signature: '0493e4053fe54134896a931230922b7c467e0a5453b997ccc1360c2538268927' });
});

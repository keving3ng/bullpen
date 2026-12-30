import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signAttestation } from '../selfdeploy/reviewer-attestation.js';
import { SIGNED_AT, SIGNING_KEY, release, submitted } from './live-deploy-fixture.test.js';

test('INFRA-424: the release job signs the reviewed commit and verdict, and the key reaches no child', async (t) => {
  const { outcome, submissions, warnings, reviewerEnv } = await release(t);
  assert.equal(outcome.code, 0, outcome.output);
  const body = submitted(submissions);
  assert.deepEqual(body['reviewer_attestation'], signAttestation(SIGNING_KEY, { commitSha: String(body['commit_sha']), verdict: 'pass' }, SIGNED_AT));
  assert.match(outcome.output, /^test\| probe found: \[\]$/m);
  assert.match(reviewerEnv, /^PATH=/m);
  assert.equal(reviewerEnv.includes(SIGNING_KEY), false);
  assert.equal(`${outcome.output}${submissions[0]?.body ?? ''}`.includes(SIGNING_KEY), false);
  assert.deepEqual(warnings, []);
});

test('INFRA-424: a reviewer key that cannot be read sends the release unsigned with one warning', async (t) => {
  const { outcome, submissions, warnings } = await release(t, { readKey: async () => { throw new Error('secret keg-reviewer-key: vault_secret_missing'); } });
  assert.equal(outcome.code, 0, outcome.output);
  assert.equal(submitted(submissions)['reviewer_verdict'], 'pass');
  assert.equal('reviewer_attestation' in submitted(submissions), false);
  assert.deepEqual(warnings, ['release sent unsigned, the reviewer key could not be read: secret keg-reviewer-key: vault_secret_missing']);
});

test('INFRA-424: a release held for Kevin is not signed and reads no key', async (t) => {
  const { submissions, warnings } = await release(t, { answer: { needs_kevin: 'It deletes stored data that no ticket asked for.' }, readKey: async () => { throw new Error('the key was read'); } });
  assert.equal(submitted(submissions)['reviewer_verdict'], 'objected');
  assert.equal('reviewer_attestation' in submitted(submissions), false);
  assert.deepEqual(warnings, []);
});

test('INFRA-424: the root signer signs only the commit of the release in progress', async (t) => {
  const { outcome, submissions, warnings } = await release(t, { releaseCommit: 'd'.repeat(40), readKey: async () => { throw new Error('the key was read'); } });
  assert.equal(outcome.code, 0, outcome.output);
  assert.equal('reviewer_attestation' in submitted(submissions), false);
  assert.deepEqual(warnings, ['release sent unsigned, the commit to sign is not the one this release ships']);
});

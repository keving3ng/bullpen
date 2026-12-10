import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import type { CredentialOutcome } from '../clients/github-credential.js';
import type { GithubSecretName } from './credential-probe.js';
import { githubAuthPaused } from './credential-pause.js';
import { createCredentialProbe } from './credential-probe.js';

const LIVE_TOKEN = 'github_pat_LIVE_SECRET_VALUE_0123456789';

interface Harness {
  db: ReturnType<typeof openDatabase>;
  probe: ReturnType<typeof createCredentialProbe>;
  statuses: CredentialOutcome[];
  seenAuth: string[];
}

function harness(projects: { githubTokenSecret?: 'github-token-infra' }[] = []): Harness {
  const db = openDatabase(':memory:');
  const statuses: CredentialOutcome[] = [];
  const seenAuth: string[] = [];
  const check = async (token: string): Promise<CredentialOutcome> => {
    seenAuth.push(token);
    return statuses.shift() ?? 'accepted';
  };
  const getSecret = async (name: GithubSecretName): Promise<string> => {
    if (name === 'github-keg-cli-token') throw new Error('absent');
    return LIVE_TOKEN;
  };
  const probe = createCredentialProbe({ db, redactor: new Redactor(), check, getSecret, projects: () => projects, now: () => new Date() });
  return { db, probe, statuses, seenAuth };
}

test('BULLPEN-153: a 401 sets the pause and sends one notice, however many probes reject', async () => {
  const { db, probe, statuses } = harness();
  assert.equal(probe.state(), 'unknown');
  statuses.push('rejected', 'rejected');
  await probe.probeAll();
  await probe.probeAll();
  assert.equal(githubAuthPaused(db, new Date()), true);
  assert.equal(probe.state(), 'rejected');
  const errors = listEvents(db, 0, 100).filter((event) => event.kind === 'error' && event.payload['stage'] === 'github_auth');
  assert.equal(errors.length, 1);
});

test('BULLPEN-153: an accepted probe lifts the pause a rejection set', async () => {
  const { db, probe, statuses } = harness();
  statuses.push('rejected');
  await probe.probeAll();
  assert.equal(githubAuthPaused(db, new Date()), true);
  await probe.probeAll();
  assert.equal(githubAuthPaused(db, new Date()), false);
  assert.equal(probe.state(), 'ok');
});

test('BULLPEN-153: an inconclusive probe is unknown, never a pause', async () => {
  const { db, probe, statuses } = harness();
  statuses.push('inconclusive');
  await probe.probeAll();
  assert.equal(githubAuthPaused(db, new Date()), false);
  assert.equal(probe.state(), 'unknown');
});

test('BULLPEN-153: each distinct GitHub credential is probed once, the absent Keg CLI one skipped', async () => {
  const { probe, seenAuth } = harness([{ githubTokenSecret: 'github-token-infra' }, { githubTokenSecret: 'github-token-infra' }, {}]);
  await probe.probeAll();
  assert.equal(seenAuth.length, 2);
});

test('BULLPEN-153: the token value appears in no event', async () => {
  const { db, probe, statuses } = harness();
  statuses.push('rejected');
  await probe.probeAll();
  await probe.probeAll();
  assert.doesNotMatch(JSON.stringify(listEvents(db, 0, 100)), new RegExp(LIVE_TOKEN));
});

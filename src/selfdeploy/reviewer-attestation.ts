import { createHmac } from 'node:crypto';
import { errorMessage } from '../errors.js';
import { readResult } from '../read-result.js';
import { SELF_DEPLOY_SERVICE } from './submit.js';

const SIGNING_DOMAIN = 'keg-reviewer-attestation-v1';
const MS_PER_SECOND = 1000;

export interface ReviewedCommit {
  commitSha: string;
  verdict: 'pass' | 'minor_only';
}

export interface ReviewerAttestation {
  verdict: ReviewedCommit['verdict'];
  signed_at: number;
  signature: string;
}

export type Signing = { signed: true; attestation: ReviewerAttestation } | { signed: false; reason: string };

export type Attest = (reviewed: ReviewedCommit, releaseCommit: string) => Promise<Signing>;

export interface ReviewerAttesterDeps {
  readKey: () => Promise<string>;
  now: () => number;
  warn: (reason: string) => void;
}

export function signAttestation(key: string, { commitSha, verdict }: ReviewedCommit, signedAt: number): ReviewerAttestation {
  const signingText = [SIGNING_DOMAIN, SELF_DEPLOY_SERVICE, commitSha, verdict, String(signedAt)].join('\n');
  return { verdict, signed_at: signedAt, signature: createHmac('sha256', key).update(signingText).digest('hex') };
}

export function createReviewerAttester({ readKey, now, warn }: ReviewerAttesterDeps): Attest {
  const unsigned = (reason: string): Signing => {
    warn(`release sent unsigned, ${reason}`);
    return { signed: false, reason };
  };
  return async (reviewed, releaseCommit) => {
    if (reviewed.commitSha !== releaseCommit) return unsigned('the commit to sign is not the one this release ships');
    const key = await readResult(readKey);
    if (!key.read) return unsigned(`the reviewer key could not be read: ${errorMessage(key.error)}`);
    return { signed: true, attestation: signAttestation(key.value, reviewed, Math.floor(now() / MS_PER_SECOND)) };
  };
}

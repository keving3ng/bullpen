import type { DatabaseSync } from 'node:sqlite';
import { reportSafely, sleepUnlessAborted } from '../async.js';
import { DEFAULT_GITHUB_TOKEN_SECRET, githubTokenSecretOf, KEG_CLI_TOKEN_SECRET, type GithubTokenSecretName, type ProjectConfig } from '../config.js';
import type { CredentialOutcome } from '../clients/github-credential.js';
import type { Redactor } from '../store/redact.js';
import { githubAuthPaused, recordGithubAuthAccepted, recordGithubProbeRejection } from './credential-pause.js';

export const CREDENTIAL_PROBE_INTERVAL_MS = 30 * 60_000;

export type GithubSecretName = GithubTokenSecretName | typeof KEG_CLI_TOKEN_SECRET;

export type CredentialState = 'ok' | 'rejected' | 'unknown';

export function githubSecretNames(projects: readonly Pick<ProjectConfig, 'githubTokenSecret'>[]): GithubSecretName[] {
  const names = new Set<GithubSecretName>([DEFAULT_GITHUB_TOKEN_SECRET, KEG_CLI_TOKEN_SECRET]);
  for (const project of projects) names.add(githubTokenSecretOf(project));
  return [...names];
}

export interface CredentialProbeDeps {
  db: DatabaseSync;
  redactor: Redactor;
  check: (token: string) => Promise<CredentialOutcome>;
  getSecret: (name: GithubSecretName) => Promise<string>;
  projects: () => readonly Pick<ProjectConfig, 'githubTokenSecret'>[];
  now: () => Date;
}

export interface CredentialProbe {
  probeAll(): Promise<void>;
  state(): CredentialState;
}

async function probeOne(deps: CredentialProbeDeps, name: GithubSecretName): Promise<CredentialOutcome> {
  let token: string;
  try {
    token = await deps.getSecret(name);
  } catch {
    return 'inconclusive';
  }
  return deps.check(token);
}

export function createCredentialProbe(deps: CredentialProbeDeps): CredentialProbe {
  let lastResult: CredentialState = 'unknown';
  return {
    async probeAll() {
      const outcomes: CredentialOutcome[] = [];
      for (const name of githubSecretNames(deps.projects())) {
        const outcome = await probeOne(deps, name);
        outcomes.push(outcome);
        if (outcome === 'rejected') recordGithubProbeRejection(deps.db, deps.redactor, deps.now(), name);
      }
      if (outcomes.includes('rejected')) {
        lastResult = 'rejected';
        return;
      }
      const accepted = outcomes.includes('accepted');
      lastResult = accepted ? 'ok' : 'unknown';
      if (accepted) recordGithubAuthAccepted(deps.db, deps.redactor);
    },
    state() {
      if (lastResult === 'rejected' || githubAuthPaused(deps.db, deps.now())) return 'rejected';
      return lastResult === 'ok' ? 'ok' : 'unknown';
    },
  };
}

export async function runCredentialProbe(probe: CredentialProbe, signal: AbortSignal, onError: (error: unknown) => void): Promise<void> {
  while (!signal.aborted) {
    try {
      await probe.probeAll();
    } catch (error) {
      reportSafely(onError, error);
    }
    await sleepUnlessAborted(CREDENTIAL_PROBE_INTERVAL_MS, signal);
  }
}

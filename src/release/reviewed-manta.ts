import { sleepUnlessAborted } from '../async.js';
import { createKegRequester } from '../clients/keg.js';
import type { KegMinterClient } from '../clients/keg.js';
import { errorMessage, isRecord } from '../errors.js';
import { CREDENTIAL_TTL_SECONDS } from './store.js';

const COMMIT_SHA = /^[0-9a-f]{40}$/;
const RUNNING_STATES: readonly string[] = ['queued', 'running'];
const SUCCEEDED_STATE = 'succeeded';
const JOB_POLL_MS = 5000;
const JOB_WAIT_MS = 60 * 60 * 1000;

export interface LiveRelease {
  commit: string | undefined;
  releaseId: string;
}

export interface CredentialRequest {
  service: string;
  subject: string;
  workbenchTaskId?: string;
}

export interface MantaDeploy {
  service: string;
  token: string;
  buildJobId: string;
  sourceTask: string;
  releaseId: string;
  force: boolean;
  signal: AbortSignal;
  beforeDeploy: () => Promise<void>;
}

export interface Manta {
  withCredential<T>(request: CredentialRequest, use: (token: string) => Promise<T>): Promise<T>;
  live(service: string, token: string): Promise<LiveRelease>;
  deploy(input: MantaDeploy): Promise<string>;
}

export interface MantaOptions {
  kegUrl: string;
  agent: string;
  fetch: typeof fetch;
  minter: Pick<KegMinterClient, 'mintCredential' | 'revokeCredential'>;
  readMinterToken: () => Promise<string | undefined>;
  registerSecret: (value: string) => void;
  onRevokeFailed: (service: string, message: string) => void;
  pollMs?: number;
}

function text(record: unknown, key: string): string {
  const value = isRecord(record) ? record[key] : undefined;
  if (typeof value !== 'string' || value === '') throw new Error(`Manta's answer has no ${key}`);
  return value;
}

export function createManta(options: MantaOptions): Manta {
  const send = createKegRequester(options.kegUrl, options.agent, options.fetch);

  const minterToken = async (): Promise<string> => {
    const token = await options.readMinterToken();
    if (token === undefined) throw new Error('the Manta minter token is not in the vault');
    return token;
  };

  const finished = async (token: string, jobId: string, signal: AbortSignal): Promise<Record<string, unknown>> => {
    const job = await send({ method: 'GET', path: `/api/jobs/${encodeURIComponent(jobId)}`, token });
    const state = text(job, 'state');
    if (RUNNING_STATES.includes(state)) {
      await sleepUnlessAborted(options.pollMs ?? JOB_POLL_MS, signal);
      signal.throwIfAborted();
      return finished(token, jobId, signal);
    }
    const result = isRecord(job) && isRecord(job['result']) ? job['result'] : undefined;
    if (state !== SUCCEEDED_STATE || result === undefined) throw new Error(`Manta job ${jobId} ended ${state}: ${JSON.stringify(result ?? {})}`);
    return result;
  };

  return {
    async withCredential(request, use) {
      const minted = await options.minter.mintCredential({ ...request, ttlSeconds: CREDENTIAL_TTL_SECONDS }, await minterToken());
      options.registerSecret(minted.token);
      try {
        return await use(minted.token);
      } finally {
        try {
          await options.minter.revokeCredential(minted.id, await minterToken());
        } catch (error) {
          options.onRevokeFailed(request.service, errorMessage(error));
        }
      }
    },
    async live(service, token) {
      const payload = await send({ method: 'GET', path: `/api/services/${encodeURIComponent(service)}/releases`, token });
      const items: unknown = isRecord(payload) ? payload['items'] : undefined;
      if (!Array.isArray(items)) throw new Error('Manta did not list the releases');
      const newest: unknown = items[0];
      const releaseId = text(newest, 'id');
      const recorded = isRecord(newest) ? newest['commit'] : undefined;
      if (recorded === null || recorded === undefined || recorded === '') return { commit: undefined, releaseId };
      if (typeof recorded !== 'string' || !COMMIT_SHA.test(recorded)) throw new Error('Manta records no full commit for the live release');
      return { commit: recorded, releaseId };
    },
    async deploy({ service, token, buildJobId, sourceTask, releaseId, force, signal, beforeDeploy }) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(JOB_WAIT_MS)]);
      const image = text(await finished(token, buildJobId, deadline), 'image');
      const path = `/api/services/${encodeURIComponent(service)}`;
      const plan = await send({ method: 'POST', path: `${path}/plan`, token, body: { image } });
      await beforeDeploy();
      const job = await send({
        method: 'POST',
        path: `${path}/deploy`,
        token,
        body: { image, plan_id: text(plan, 'plan_id'), idempotency_key: `bullpen-release-${releaseId}`, source_task: sourceTask, ...(force ? { force } : {}) },
      });
      const deployed = await finished(token, text(job, 'id'), deadline);
      if (deployed['health'] !== 'passed') throw new Error(`Manta did not report ${service} healthy after the deploy`);
      return text(deployed, 'release_id');
    },
  };
}

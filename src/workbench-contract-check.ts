import type { DatabaseSync } from 'node:sqlite';
import { errorMessage, isRecord } from './errors.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';
import { WORKBENCH_CONTRACT_HASH } from './workbench-contract.js';

const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface WorkbenchContractCheckDeps {
  db: DatabaseSync;
  redactor: Redactor;
  readMeta: () => Promise<unknown>;
}

function publishedHash(meta: unknown): string {
  const contract = isRecord(meta) ? meta['contract'] : undefined;
  const hash = isRecord(contract) ? contract['hash'] : undefined;
  if (typeof hash !== 'string' || !SHA256_HEX.test(hash)) throw new Error('/api/meta gave no contract hash');
  return hash;
}

async function contractProblem(readMeta: () => Promise<unknown>): Promise<string | undefined> {
  try {
    const live = publishedHash(await readMeta());
    if (live === WORKBENCH_CONTRACT_HASH) return undefined;
    return `Workbench's lists changed: it publishes contract ${live}, Bullpen was built with ${WORKBENCH_CONTRACT_HASH}. Refresh test/contracts/workbench.json and src/workbench-contract.ts.`;
  } catch (error) {
    return `Workbench's contract could not be compared: ${errorMessage(error)}`;
  }
}

export async function checkWorkbenchContract(deps: WorkbenchContractCheckDeps): Promise<void> {
  const message = await contractProblem(deps.readMeta);
  if (message !== undefined) appendEvent(deps.db, deps.redactor, { actor: 'bullpen', kind: 'error', payload: { stage: 'workbench_contract', message } });
}

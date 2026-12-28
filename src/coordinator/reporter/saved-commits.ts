import type { DatabaseSync } from 'node:sqlite';
import { errorMessage } from '../../errors.js';
import { findAgentExitJson, findLastAgentRunOfRun } from '../../store/agent-runs.js';
import type { Decision } from '../finalize.js';
import { applyBundle } from './container-files.js';
import type { CommitCheckout } from './container-files.js';
import { unsavedCommitsDecision } from './container-hold.js';
import { agentRecordSchema } from './contract.js';
import type { Files } from './files.js';
import { BECKWITH } from './launchers.js';

function savedFiles(db: DatabaseSync, agentRunId: string): Files | undefined {
  const json = findAgentExitJson(db, agentRunId);
  if (json === undefined) throw new Error(`the saved output of agent run ${agentRunId} is gone`);
  const record = agentRecordSchema.parse(JSON.parse(json));
  return record.kind === 'exit' ? record.files : undefined;
}

export async function applySavedCommits(db: DatabaseSync, runId: string, checkout: CommitCheckout | undefined): Promise<Decision | undefined> {
  const agentRun = findLastAgentRunOfRun(db, runId);
  if (agentRun?.exited !== true) return undefined;
  try {
    const files = savedFiles(db, agentRun.id);
    if (files?.bundle !== undefined && checkout === undefined) return unsavedCommitsDecision(`commits from ${BECKWITH} are only in the saved output of agent run ${agentRun.id}, unchecked and not pushed`);
    if (files?.bundle !== undefined && checkout !== undefined) await applyBundle(checkout, files.bundle);
    return files?.unsavedCommits === undefined ? undefined : unsavedCommitsDecision(files.unsavedCommits);
  } catch (error) {
    return unsavedCommitsDecision(errorMessage(error));
  }
}

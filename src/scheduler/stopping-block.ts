import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { Redactor } from '../store/redact.js';

const FIRST_RETRY_MS = 15 * 60 * 1000;
const MAX_RETRY_MS = 6 * 60 * 60 * 1000;

export interface StoppingBlockDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: WorkbenchClient;
  now: () => Date;
}

interface FailedWrite {
  version: number;
  failures: number;
  retryAt: number;
}

const failedWrites = new WeakMap<DatabaseSync, Map<string, FailedWrite>>();

function failedWritesOf(db: DatabaseSync): Map<string, FailedWrite> {
  const known = failedWrites.get(db) ?? new Map<string, FailedWrite>();
  failedWrites.set(db, known);
  return known;
}

export async function writeStoppingBlock(deps: StoppingBlockDeps, ticket: WorkbenchTicket, label: string, blocker: Record<string, unknown>): Promise<void> {
  const failed = failedWritesOf(deps.db);
  const earlier = failed.get(ticket.id);
  const repeat = earlier?.version === ticket.version ? earlier : undefined;
  const now = deps.now().getTime();
  if (repeat !== undefined && now < repeat.retryAt) return;
  try {
    await deps.workbench.updateTicket(ticket.id, ticket.version, { status: 'blocked', blocker });
    failed.delete(ticket.id);
  } catch (error) {
    const failures = (repeat?.failures ?? 0) + 1;
    failed.set(ticket.id, { version: ticket.version, failures, retryAt: now + Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS) });
    if (repeat !== undefined) return;
    const cause = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
    console.error(deps.redactor.redact(`bullpen: could not show ${ticket.id} as blocked on ${label} (version ${ticket.version}, ${cause}); it stays refused`));
  }
}

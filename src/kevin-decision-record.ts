import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from './clients/workbench.js';
import type { WorkbenchAskClient } from './clients/workbench.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';

export type KevinDecisionRecorder = (ticket: string, what: string, outcome: string, closes: boolean) => Promise<string | undefined>;

export interface DecisionRecorderDeps {
  db: DatabaseSync;
  redactor: Redactor;
  asks: Pick<WorkbenchAskClient, 'recordDecision'> | undefined;
  ownerTelegramId: number;
  tellKevin: (text: string) => Promise<unknown>;
}

async function failureOf(deps: DecisionRecorderDeps, ticket: string, what: string, outcome: string, closes: boolean): Promise<string | undefined> {
  if (deps.asks === undefined) return 'Bullpen has no Workbench approval token';
  try {
    await deps.asks.recordDecision(ticket, deps.redactor.redact(what), deps.redactor.redact(outcome), String(deps.ownerTelegramId), closes);
    return undefined;
  } catch (error) {
    if (!(error instanceof WorkbenchError)) throw error;
    return `Workbench answered ${error.status}: ${error.message}`;
  }
}

export function createKevinDecisionRecorder(deps: DecisionRecorderDeps): KevinDecisionRecorder {
  return async (ticket, what, outcome, closes) => {
    const failure = await failureOf(deps, ticket, what, outcome, closes);
    if (failure === undefined) return undefined;
    appendEvent(deps.db, deps.redactor, { actor: 'bullpen', kind: 'error', ticket, payload: { stage: 'ticket_decision_record', message: failure } });
    const warning = `Your answer on ${ticket} was not recorded in Workbench as your decision, so the release review will not count it. Record it in Workbench if it approves something.`;
    await deps.tellKevin(warning);
    return warning;
  };
}

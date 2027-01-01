import type { DatabaseSync } from 'node:sqlite';
import { WorkbenchError } from '../clients/workbench.js';
import type { CreateTicketInput, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { recordCheckFiling, WEEKLY_REVIEW_INTRO } from '../check-filing.js';
import { errorMessage } from '../errors.js';
import { appendEvent } from '../store/events.js';
import { hasHumanHold } from '../trusted-start.js';
import type { Redactor } from '../store/redact.js';
import { fenceUntrusted } from '../untrusted.js';
import type { FindingObservation } from './findings-lifecycle.js';
import { isFinalStatus } from '../workbench-contract.js';

export const REVIEW_TICKET_LABEL = 'weekly-review';
const HELD_LABEL = 'decision';
const MAX_REFILES = 5;
const NOT_FOUND = 404;
const ACTOR = 'audit';
export const REVIEW_COMMENT_PREFIX = 'Weekly review:';

export interface TicketDeps {
  db: DatabaseSync;
  workbench: Pick<WorkbenchClient, 'createTicket' | 'comment' | 'getTicket'>;
  redactor: Redactor;
  projectId: string;
  listed: ReadonlySet<string>;
}

export interface FindingAction {
  ticket: string | undefined;
  note: string;
  closed?: boolean;
}

function needsKevin({ finding }: FindingObservation): boolean {
  return finding.category === 'security' || finding.decision !== 'none';
}

function detailOf(deps: TicketDeps, observation: FindingObservation): string {
  const { finding } = observation;
  const evidence = observation.evidence.map((item) => `${item.kind} ${item.ref}`).join(', ');
  return deps.redactor.redact(`Finding ${observation.id}. Evidence: ${evidence}.\n\n${fenceUntrusted('events', finding.recommendation.trim())}`);
}

async function openTicket(deps: TicketDeps, id: string | undefined): Promise<WorkbenchTicket | undefined> {
  if (id === undefined) return undefined;
  try {
    const ticket = await deps.workbench.getTicket(id);
    return isFinalStatus(ticket.status) ? undefined : ticket;
  } catch (error) {
    if (error instanceof WorkbenchError && error.status === NOT_FOUND) return undefined;
    throw error;
  }
}

function rememberedTicket(deps: TicketDeps, findingId: string): string | undefined {
  const row = deps.db
    .prepare("SELECT ticket FROM events WHERE kind = 'review_ticket' AND json_extract(payload, '$.finding') = ? ORDER BY id DESC LIMIT 1")
    .get(findingId);
  return row === undefined ? undefined : String(row['ticket']);
}

async function update(deps: TicketDeps, ticket: string, observation: FindingObservation): Promise<FindingAction> {
  await deps.workbench.comment(ticket, `${REVIEW_COMMENT_PREFIX} seen again. The text below comes from a model reading logs.\n\n${detailOf(deps, observation)}`);
  return { ticket, note: 'updated' };
}

async function create(deps: TicketDeps, observation: FindingObservation, key: string): Promise<WorkbenchTicket> {
  const input: CreateTicketInput = {
    projectId: deps.projectId,
    title: deps.redactor.redact(observation.finding.title.replace(/\s+/g, ' ').trim()),
    description: `${WEEKLY_REVIEW_INTRO}\n\n${detailOf(deps, observation)}`,
    acceptance: 'The problem is fixed, or the ticket is cancelled with the reason it needs no fix.',
    labels: needsKevin(observation) ? [REVIEW_TICKET_LABEL, HELD_LABEL] : [REVIEW_TICKET_LABEL],
    status: 'ready',
    idempotencyKey: key,
  };
  const ticket = await deps.workbench.createTicket(input);
  recordCheckFiling(deps.db, deps.redactor, input, ticket);
  return ticket;
}

function needsAnother(observation: FindingObservation, ticket: WorkbenchTicket): boolean {
  if (ticket.status === 'done') return !observation.filedBefore || observation.recurrence;
  return ticket.status !== 'cancelled' && needsKevin(observation) && !hasHumanHold(ticket);
}

async function fileNew(deps: TicketDeps, observation: FindingObservation): Promise<FindingAction> {
  const baseKey = `${REVIEW_TICKET_LABEL}:${observation.id}`;
  let ticket = await create(deps, observation, baseKey);
  for (let refile = 0; needsAnother(observation, ticket) && refile < MAX_REFILES; refile += 1) {
    ticket = await create(deps, observation, `${baseKey}:after-${ticket.id}`);
  }
  if (ticket.status === 'cancelled') return { ticket: ticket.id, note: 'dropped earlier: the ticket was cancelled', closed: true };
  if (ticket.status === 'done') return { ticket: ticket.id, note: 'done: no new evidence since', closed: true };
  return { ticket: ticket.id, note: 'filed' };
}

async function actOn(deps: TicketDeps, observation: FindingObservation): Promise<FindingAction> {
  if (observation.next === 'resolved') return { ticket: undefined, note: 'not filed: the evidence predates the fix' };
  const named = observation.finding.existing_ticket;
  const listed = named !== undefined && deps.listed.has(named) ? named : undefined;
  const found = await openTicket(deps, listed) ?? await openTicket(deps, rememberedTicket(deps, observation.id));
  const open = found !== undefined && needsKevin(observation) && !hasHumanHold(found) ? undefined : found;
  const action = open === undefined ? await fileNew(deps, observation) : await update(deps, open.id, observation);
  if (action.ticket !== undefined) {
    appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'review_ticket', ticket: action.ticket, payload: { finding: observation.id } });
  }
  return action;
}

export async function actOnFindings(deps: TicketDeps, observations: readonly FindingObservation[]): Promise<Map<string, FindingAction>> {
  const actions = new Map<string, FindingAction>();
  for (const observation of observations) {
    try {
      actions.set(observation.id, await actOn(deps, observation));
    } catch (error) {
      const message = deps.redactor.redact(errorMessage(error));
      appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', payload: { stage: 'weekly review ticket', finding: observation.id, message } });
      actions.set(observation.id, { ticket: undefined, note: `not filed: ${message}` });
    }
  }
  return actions;
}

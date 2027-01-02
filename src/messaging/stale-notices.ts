import type { TicketState } from '../clients/workbench.js';
import { FAILED_STATES, SUCCEEDED } from '../selfdeploy/await-outcome.js';
import { appendEvent } from '../store/events.js';
import { storedBlockedQuestion } from '../triage/events.js';
import type { BlockedQuestion } from '../triage/events.js';
import { isOpenTriageQuestion } from '../triage/tap.js';
import { OPEN_STATES, openListedTickets, openNoticeRefs } from './decision-queue.js';
import type { StaleAskDeps } from './stale-asks.js';
import { recordWithdrawnButton } from './withdrawn-buttons.js';
import { NOT_AWAITING_START_STATUSES } from '../workbench-contract.js';

const SINGLE_START_REF = /^start-(?!list:).+-[0-9a-f]{64}$/;
const TRIAGE_REF = /^triage:(\d+)$/;
const DEPLOY_REF = /^selfdeploy:(.+)$/;
const LIST_START_REF = /^start-list:/;
const REOFFER_REF = /^start-reoffer:([^:]+):/;
const ENDED_DEPLOY_STATES: readonly string[] = [SUCCEEDED, ...FAILED_STATES];

function statusLabel(status: string): string {
  return `Withdrawn: ticket ${/^[a-z_]{1,32}$/.test(status) ? status.replace(/_/g, ' ') : 'changed'}`;
}

async function triageLabel(deps: StaleAskDeps, question: BlockedQuestion): Promise<string | undefined> {
  if (!isOpenTriageQuestion(deps.db, question)) return 'Withdrawn: answered or replaced';
  const state: TicketState = await deps.ticketState(question.ticket);
  return state.ticket.status === 'blocked' ? undefined : statusLabel(state.ticket.status);
}

function deployLabel(deps: StaleAskDeps, id: string): string | undefined {
  const row = deps.db.prepare('SELECT state FROM self_deploy_outcomes WHERE id = ?').get(id);
  return row !== undefined && ENDED_DEPLOY_STATES.includes(String(row['state'])) ? 'Withdrawn: that release already ended' : undefined;
}

async function listLabel(deps: StaleAskDeps, ref: string): Promise<string | undefined> {
  const listed = openListedTickets(deps.db, ref, OPEN_STATES);
  if (listed.length === 0) return undefined;
  const states = await Promise.all(listed.map((ticket) => deps.ticketState(ticket)));
  return states.every((state) => NOT_AWAITING_START_STATUSES.includes(state.ticket.status)) ? 'Withdrawn: no ticket on this list still waits for a start' : undefined;
}

async function reofferLabel(deps: StaleAskDeps, ticket: string): Promise<string | undefined> {
  const { status } = (await deps.ticketState(ticket)).ticket;
  return NOT_AWAITING_START_STATUSES.includes(status) ? statusLabel(status) : undefined;
}

async function noticeLabel(deps: StaleAskDeps, ref: string): Promise<string | undefined> {
  if (LIST_START_REF.test(ref)) return listLabel(deps, ref);
  if (SINGLE_START_REF.test(ref)) return 'Withdrawn: tickets waiting for a typed start now come as one list';
  const reoffer = REOFFER_REF.exec(ref);
  if (reoffer !== null) return reofferLabel(deps, String(reoffer[1]));
  const deploy = DEPLOY_REF.exec(ref);
  if (deploy !== null) return deployLabel(deps, String(deploy[1]));
  const triage = TRIAGE_REF.exec(ref);
  const question = triage === null ? undefined : storedBlockedQuestion(deps.db, Number(triage[1]));
  return question === undefined ? undefined : triageLabel(deps, question);
}

async function refreshOne(deps: StaleAskDeps, ref: string): Promise<boolean> {
  const label = await noticeLabel(deps, ref);
  if (label === undefined) return false;
  if (TRIAGE_REF.test(ref)) recordWithdrawnButton(deps.db, deps.redactor, `${ref}:0`);
  await deps.notifier.editByRef(ref, (sent) => `${sent}\n${label}`);
  return true;
}

async function withdrawnSafely(deps: StaleAskDeps, ref: string): Promise<boolean> {
  try {
    return await refreshOne(deps, ref);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(deps.db, deps.redactor, { actor: 'bullpen', kind: 'error', payload: { stage: 'stale_notice', ref, message } });
    return false;
  }
}

export async function refreshStaleNotices(deps: StaleAskDeps): Promise<string[]> {
  const withdrawn: string[] = [];
  for (const ref of openNoticeRefs(deps.db)) {
    if (await withdrawnSafely(deps, ref)) withdrawn.push(ref);
  }
  return withdrawn;
}

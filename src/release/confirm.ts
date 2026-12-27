import type { DatabaseSync } from 'node:sqlite';
import { hasWorkbenchHoldLabel } from '../ask-first-labels.js';
import type { AskedTicket, ConfirmedTickets, TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { SeedBundle } from '../coordinator/guarded-push.js';
import { errorMessage } from '../errors.js';
import { activeHold } from '../store/holds.js';
import { waitsOnRelease } from './close.js';
import type { CloseJudge } from './judge.js';
import { releasedCommits } from './store.js';
import type { ReleaseRow } from './store.js';

const MAX_JUDGED_TICKETS = 12;
const USER_OWNER = 'user';
const SECURITY_WORD = 'security';

export interface ConfirmDeps {
  db: DatabaseSync;
  now: () => Date;
  judge: CloseJudge | undefined;
  workbench: Pick<WorkbenchClient, 'getTicketState'>;
  isTrusted: (ticket: WorkbenchTicket) => Promise<boolean>;
  mainBundle: () => Promise<SeedBundle>;
  removeBundle: (bundle: SeedBundle) => void;
  warn: (ticket: string | undefined, message: string) => void;
}

export function kevinHasSay(db: DatabaseSync, ticket: string): boolean {
  const row = db
    .prepare("SELECT 1 AS hit FROM events WHERE upper(ticket) = ? AND (kind = 'ask' OR (actor = 'kevin' AND kind != 'outside_approval')) LIMIT 1")
    .get(ticket.toUpperCase());
  return row !== undefined;
}

function askedOf(ticket: WorkbenchTicket): AskedTicket | undefined {
  const { title, description, acceptance, workType, labels, labelsUnreadable } = ticket;
  if (workType === undefined || labelsUnreadable === true) return undefined;
  return { title, description, acceptance, work_type: workType, labels };
}

function staysKevins(deps: ConfirmDeps, state: TicketState): boolean {
  const { id, labels } = state.ticket;
  if (state.blocker?.resolutionOwner === USER_OWNER) return true;
  if (labels.some((label) => label.normalize('NFKC').toLowerCase().includes(SECURITY_WORD))) return true;
  return hasWorkbenchHoldLabel(labels) || activeHold(deps.db, id, deps.now()) !== undefined || kevinHasSay(deps.db, id);
}

async function askedIfEligible(deps: ConfirmDeps, ticket: string): Promise<AskedTicket | undefined> {
  const state = await deps.workbench.getTicketState(ticket);
  if (!waitsOnRelease(state) || staysKevins(deps, state) || !(await deps.isTrusted(state.ticket))) return undefined;
  return askedOf(state.ticket);
}

async function eligibleTickets(deps: ConfirmDeps, tickets: readonly string[]): Promise<Array<[string, AskedTicket]>> {
  const eligible: Array<[string, AskedTicket]> = [];
  for (const ticket of tickets) {
    if (eligible.length === MAX_JUDGED_TICKETS) break;
    try {
      const asked = await askedIfEligible(deps, ticket);
      if (asked !== undefined) eligible.push([ticket, asked]);
    } catch (error) {
      deps.warn(ticket, errorMessage(error));
    }
  }
  return eligible;
}

async function judgeAll(deps: ConfirmDeps, judge: CloseJudge, row: ReleaseRow, eligible: ReadonlyArray<[string, AskedTicket]>): Promise<ConfirmedTickets> {
  const confirmed: ConfirmedTickets = {};
  const bundle = await deps.mainBundle();
  try {
    const shipped = new Set([row.head, ...row.commits]);
    const released = releasedCommits(deps.db);
    for (const [ticket, asked] of eligible) {
      const commits = await judge({ seedDir: bundle.dir, ticket, asked, shipped, released });
      if (commits !== undefined) confirmed[ticket] = { commits, asked };
    }
    return confirmed;
  } finally {
    deps.removeBundle(bundle);
  }
}

export async function confirmTickets(deps: ConfirmDeps, row: ReleaseRow): Promise<ConfirmedTickets> {
  const { judge } = deps;
  if (judge === undefined) return {};
  try {
    const eligible = await eligibleTickets(deps, row.closable);
    return eligible.length === 0 ? {} : await judgeAll(deps, judge, row, eligible);
  } catch (error) {
    deps.warn(undefined, errorMessage(error));
    return {};
  }
}

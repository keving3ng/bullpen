import type { DatabaseSync } from 'node:sqlite';
import { withTimeoutFallback } from '../async.js';
import { hasWorkbenchHoldLabel } from '../ask-first-labels.js';
import type { AskedTicket, ConfirmedTickets, TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { SeedBundle } from '../coordinator/guarded-push.js';
import { errorMessage } from '../errors.js';
import { ticketsNamedBy } from '../selfdeploy/scope-check.js';
import { activeHold } from '../store/holds.js';
import { hasHumanHold } from '../trusted-start.js';
import { waitsOnRelease } from './close.js';
import type { CloseJudge, JudgeRequest } from './judge.js';
import { releasedCommits } from './store.js';
import type { ReleaseRow } from './store.js';

const MAX_JUDGED_TICKETS = 12;
const JUDGING_LIMIT_MS = 5 * 60_000;
const JUDGING_OVER = 'the time allowed for judging this release ran out before this ticket';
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

function isNamedByAnAskOrKevin(db: DatabaseSync, ticket: string): boolean {
  const exact = new RegExp(`(?<![A-Za-z0-9])${ticket}(?!\\d)`, 'i');
  const prefix = ticket.slice(0, ticket.lastIndexOf('-'));
  const rows = db
    .prepare("SELECT field.value AS text FROM events, json_tree(events.payload) AS field WHERE (events.kind = 'ask' OR (events.kind = 'message' AND events.actor = 'kevin')) AND field.type = 'text' AND instr(upper(field.value), ?) > 0")
    .all(`${prefix}-`);
  return rows.map((row) => String(row['text'])).some((text) => exact.test(text) || ticketsNamedBy(text, prefix).includes(ticket));
}

export function kevinHasSay(db: DatabaseSync, ticket: string): boolean {
  const id = ticket.toUpperCase();
  const row = db
    .prepare("SELECT 1 AS hit FROM events WHERE upper(ticket) = ? AND (kind = 'ask' OR (actor = 'kevin' AND kind != 'outside_approval')) LIMIT 1")
    .get(id);
  return row !== undefined || isNamedByAnAskOrKevin(db, id);
}

function askedOf(ticket: WorkbenchTicket): AskedTicket | undefined {
  const { title, description, acceptance, workType, labels, labelsUnreadable } = ticket;
  if (workType === undefined || labelsUnreadable === true) return undefined;
  return { title, description, acceptance, work_type: workType, labels };
}

function isTextTheCreators({ createdBy, textEditedBy, textEditedByAuthenticated }: WorkbenchTicket): boolean {
  return textEditedByAuthenticated === true && textEditedBy === createdBy;
}

function staysKevins(deps: ConfirmDeps, state: TicketState): boolean {
  const { id, labels } = state.ticket;
  if (!isTextTheCreators(state.ticket) || state.retypedByAgent !== false) return true;
  if (state.blocker?.resolutionOwner === USER_OWNER) return true;
  if (labels.some((label) => label.normalize('NFKC').toLowerCase().includes(SECURITY_WORD))) return true;
  return hasHumanHold(state.ticket) || hasWorkbenchHoldLabel(labels) || activeHold(deps.db, id, deps.now()) !== undefined || kevinHasSay(deps.db, id);
}

async function stateIfEligible(deps: ConfirmDeps, ticket: string): Promise<TicketState | undefined> {
  try {
    const state = await deps.workbench.getTicketState(ticket);
    if (!waitsOnRelease(state) || staysKevins(deps, state) || !(await deps.isTrusted(state.ticket))) return undefined;
    return state;
  } catch (error) {
    deps.warn(ticket, errorMessage(error));
    return undefined;
  }
}

async function eligibleTickets(deps: ConfirmDeps, tickets: readonly string[]): Promise<Array<[string, AskedTicket]>> {
  const eligible: Array<[string, AskedTicket]> = [];
  for (const ticket of tickets) {
    if (eligible.length === MAX_JUDGED_TICKETS) break;
    const state = await stateIfEligible(deps, ticket);
    const asked = state === undefined ? undefined : askedOf(state.ticket);
    if (asked !== undefined) eligible.push([ticket, asked]);
  }
  return eligible;
}

async function confirmedIn(deps: ConfirmDeps, judge: CloseJudge, common: Pick<JudgeRequest, 'seedDir' | 'head' | 'shipped' | 'released'>, eligible: ReadonlyArray<[string, AskedTicket]>): Promise<ConfirmedTickets> {
  const confirmed: ConfirmedTickets = {};
  const deadline = deps.now().getTime() + JUDGING_LIMIT_MS;
  for (const [ticket, asked] of eligible) {
    const left = deadline - deps.now().getTime();
    if (left <= 0) {
      deps.warn(ticket, JUDGING_OVER);
      continue;
    }
    const commits = await withTimeoutFallback(judge({ ...common, ticket, asked }), left, undefined);
    if (commits !== undefined) confirmed[ticket] = { commits, asked };
  }
  return confirmed;
}

async function judgeAll(deps: ConfirmDeps, judge: CloseJudge, row: ReleaseRow, eligible: ReadonlyArray<[string, AskedTicket]>): Promise<ConfirmedTickets> {
  const bundle = await deps.mainBundle();
  try {
    return await confirmedIn(deps, judge, { seedDir: bundle.dir, head: row.head, shipped: new Set([row.head, ...row.commits]), released: releasedCommits(deps.db) }, eligible);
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

export async function recheckAtSend(deps: ConfirmDeps, confirmed: ConfirmedTickets): Promise<() => ConfirmedTickets> {
  const fresh: Array<[string, TicketState]> = [];
  for (const ticket of Object.keys(confirmed)) {
    const state = await stateIfEligible(deps, ticket);
    if (state !== undefined) fresh.push([ticket, state]);
  }
  return () => Object.fromEntries(fresh.filter(([, state]) => !staysKevins(deps, state)).flatMap(([ticket]) => Object.entries(confirmed).filter(([id]) => id === ticket)));
}

import type { DatabaseSync } from 'node:sqlite';
import { withTimeoutFallback } from '../async.js';
import type { AskedTicket, ConfirmedTickets, TicketState, WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import type { SeedBundle } from '../coordinator/guarded-push.js';
import { errorMessage } from '../errors.js';
import { activeHold } from '../store/holds.js';
import type { CloseJudge, JudgeRequest, Shortfall, Verdict } from './judge.js';
import { releasedCommits } from './store.js';
import { isKevinsBlocker, isMarkedHeld } from '../kevin-hold.js';
import type { ReleaseRow } from './store.js';

const JUDGED_AT_ONCE = 4;
const JUDGING_LIMIT_MS = 5 * 60_000;
const JUDGING_OVER = 'the time allowed for judging this release ran out before this ticket was judged';
const SECURITY_WORD = 'security';

export interface Judgement {
  confirmed: ConfirmedTickets;
  notReached: string[];
  shortfalls: Record<string, Shortfall>;
}

export interface ConfirmDeps {
  db: DatabaseSync;
  now: () => Date;
  judge: CloseJudge | undefined;
  waits: (state: TicketState) => boolean;
  workbench: Pick<WorkbenchClient, 'getTicketState'>;
  isTrusted: (ticket: WorkbenchTicket) => Promise<boolean>;
  mainBundle: () => Promise<SeedBundle>;
  removeBundle: (bundle: SeedBundle) => void;
  warn: (ticket: string | undefined, message: string) => void;
}

function isNamedByAnAskOrKevin(db: DatabaseSync, ticket: string): boolean {
  const cut = ticket.lastIndexOf('-');
  const number = new RegExp(`(?<!\\d)${ticket.slice(cut + 1)}(?!\\d)`);
  const rows = db
    .prepare("SELECT field.value AS text FROM events, json_tree(events.payload) AS field WHERE (events.kind = 'ask' OR (events.kind = 'message' AND events.actor = 'kevin')) AND field.type = 'text' AND instr(upper(field.value), ?) > 0")
    .all(ticket.slice(0, cut));
  return rows.some((row) => number.test(String(row['text'])));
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

export function staysKevins(deps: ConfirmDeps, state: TicketState): boolean {
  const { id, labels } = state.ticket;
  if (!isTextTheCreators(state.ticket) || state.retypedByAgent !== false) return true;
  if (isKevinsBlocker(state.blocker)) return true;
  if (labels.some((label) => label.normalize('NFKC').toLowerCase().includes(SECURITY_WORD))) return true;
  return isMarkedHeld(state) || activeHold(deps.db, id, deps.now()) !== undefined || kevinHasSay(deps.db, id);
}

async function stateIfEligible(deps: ConfirmDeps, ticket: string): Promise<TicketState | undefined> {
  try {
    const state = await deps.workbench.getTicketState(ticket);
    if (!deps.waits(state) || staysKevins(deps, state) || !(await deps.isTrusted(state.ticket))) return undefined;
    return state;
  } catch (error) {
    deps.warn(ticket, errorMessage(error));
    return undefined;
  }
}

async function eligibleTickets(deps: ConfirmDeps, tickets: readonly string[]): Promise<Array<[string, AskedTicket]>> {
  const eligible: Array<[string, AskedTicket]> = [];
  for (const ticket of tickets) {
    const state = await stateIfEligible(deps, ticket);
    const asked = state === undefined ? undefined : askedOf(state.ticket);
    if (asked !== undefined) eligible.push([ticket, asked]);
  }
  return eligible;
}

async function judgeInTime(deps: ConfirmDeps, judge: CloseJudge, common: Pick<JudgeRequest, 'seedDir' | 'head' | 'shipped' | 'released'>, eligible: ReadonlyArray<[string, AskedTicket]>): Promise<Judgement> {
  const deadline = deps.now().getTime() + JUDGING_LIMIT_MS;
  const rulings = new Map<string, Verdict>();
  const queue = [...eligible];
  const judgeFromQueue = async (): Promise<void> => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const left = deadline - deps.now().getTime();
      if (left <= 0) return;
      const [ticket, asked] = next;
      const ruling = await withTimeoutFallback(judge({ ...common, ticket, asked }), left, undefined);
      if (ruling !== undefined) rulings.set(ticket, ruling);
    }
  };
  await Promise.all(Array.from({ length: JUDGED_AT_ONCE }, judgeFromQueue));
  const confirmed: ConfirmedTickets = {};
  const shortfalls: Record<string, Shortfall> = {};
  for (const [ticket, asked] of eligible) {
    const ruling = rulings.get(ticket);
    if (ruling?.kind === 'delivered') confirmed[ticket] = { commits: ruling.commits, asked };
    else if (ruling !== undefined) shortfalls[ticket] = ruling;
  }
  const notReached = eligible.map(([ticket]) => ticket).filter((ticket) => (rulings.get(ticket)?.kind ?? 'later') === 'later');
  for (const ticket of notReached.filter((id) => !rulings.has(id))) deps.warn(ticket, JUDGING_OVER);
  return { confirmed, notReached, shortfalls };
}

async function judgeAll(deps: ConfirmDeps, judge: CloseJudge, row: ReleaseRow, eligible: ReadonlyArray<[string, AskedTicket]>): Promise<Judgement> {
  const bundle = await deps.mainBundle();
  try {
    return await judgeInTime(deps, judge, { seedDir: bundle.dir, head: row.head, shipped: new Set([row.head, ...row.commits]), released: releasedCommits(deps.db) }, eligible);
  } finally {
    deps.removeBundle(bundle);
  }
}

export async function confirmTickets(deps: ConfirmDeps, row: ReleaseRow): Promise<Judgement> {
  const { judge } = deps;
  if (judge === undefined) return { confirmed: {}, notReached: [], shortfalls: {} };
  const eligible = await eligibleTickets(deps, row.closable);
  if (eligible.length === 0) return { confirmed: {}, notReached: [], shortfalls: {} };
  try {
    return await judgeAll(deps, judge, row, eligible);
  } catch (error) {
    deps.warn(undefined, errorMessage(error));
    return { confirmed: {}, notReached: eligible.map(([ticket]) => ticket), shortfalls: {} };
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

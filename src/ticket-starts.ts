import type { DatabaseSync } from 'node:sqlite';
import { isStartNotFound, isStartPending } from './clients/keg-ticket-starts.js';
import type { KegTicketStartsClient, TicketStart } from './clients/keg-ticket-starts.js';
import type { WorkbenchClient, WorkbenchTicket } from './clients/workbench.js';
import type { Notice, NoticeButton } from './messaging/notifier.js';
import { offerStartButtons } from './messaging/ask-buttons.js';
import { recordKevinHold } from './kevin-hold.js';
import { START_NOW_OPTION } from './outside-answers.js';
import { openListedTickets, UNANSWERED_STATES } from './messaging/decision-queue.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';
import { closeTicketStart, findOpenTicketStart, isTicketStartRecorded, listUnansweredTicketStarts, markTicketStartApproved, recordTicketStart } from './store/ticket-starts.js';
import type { TicketStartRow } from './store/ticket-starts.js';
import { selfStartProjectOf } from './scheduler/self-start-rule.js';
import { hasKegRuleCreator, hasTrustedCreator, hasTrustedText } from './trusted-start.js';
import { ticketFingerprint } from './triage/approval.js';

export type StartStatus = 'approved' | 'auto_approved' | 'unasked' | 'waiting' | 'unavailable';

export const START_UNAPPROVED_REASON = 'tickets in protected projects start only after Kevin approves them in keg-stamper, which Bullpen asks for by itself, or when he asks for the start in Telegram';
export const START_TEXT_CHANGED_OUTCOME = 'start_text_changed';
export const START_DENIED_REASON = 'Denied by Kevin in keg-stamper';

const KEG_RULE_DECIDER = 'auto';
const TOLD_KEVIN_STATE = 'listed_for_kevin';

function mayBeKegsOwnRule(ticket: WorkbenchTicket, start: TicketStart): boolean {
  if (start.decidedBy === undefined ? !hasKegRuleCreator(ticket) : start.decidedBy !== KEG_RULE_DECIDER) return false;
  if (!hasTrustedText(ticket)) return true;
  return selfStartProjectOf(ticket) !== undefined && (start.decidedBy !== undefined || hasTrustedCreator(ticket));
}

export async function reofferStart(deps: { db: DatabaseSync; redactor: Redactor; notify: (notice: Notice) => Promise<unknown> }, project: string, ticket: WorkbenchTicket, option: string = START_NOW_OPTION): Promise<void> {
  const fingerprint = ticketFingerprint(ticket);
  const buttons = offerStartButtons(deps.db, deps.redactor, STARTS_ACTOR, { ticket: ticket.id.toUpperCase(), fingerprint }, option, option);
  await deps.notify({
    kind: 'approval_request', ref: `start-reoffer:${ticket.id}:${option}:${fingerprint}`, topic: project,
    text: 'Your answer was not tied to the text this ticket has now, so nothing was started or queued.\nRead it again, then tap.',
    tickets: [{ id: ticket.id, title: ticket.title }], buttons,
  });
}

const ONE_HELD = 'This may touch something you keep for yourself, so it did not start.\nTo start it, type: ';
const MANY_HELD = 'These may touch something you keep for yourself, so they did not start.\nTo start one, type its line:';

const LIST_TITLE_LIMIT = 80;

function oneLine(title: string): string {
  return title.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, LIST_TITLE_LIMIT);
}

function typedStartNotice(project: string, tickets: readonly StartQuestion[]): Notice {
  const base = { kind: 'approval_request' as const, ref: typedStartRef(project) };
  const [only] = tickets;
  if (only !== undefined && tickets.length === 1) {
    return { ...base, text: `${ONE_HELD}start ${only.id}`, tickets: [{ id: only.id, title: only.title }] };
  }
  return { ...base, text: [MANY_HELD, ...tickets.map((ticket) => `start ${ticket.id} (${oneLine(ticket.title)})`)].join('\n') };
}

function typedStartRef(project: string): string {
  return `start-list:${project}`;
}

const DENIED_ACTION = 'Move the ticket back to Ready to be asked again';
const READY_STATUS = 'ready';
const STARTS_ACTOR = 'ticket-starts';

export interface StartQuestion {
  id: string;
  title: string;
  fingerprint: string;
}

export interface TicketStartGateDeps {
  notify: (notice: Notice) => Promise<unknown>;
  db: DatabaseSync;
  redactor: Redactor;
  keg: KegTicketStartsClient;
  workbench: Pick<WorkbenchClient, 'getTicket' | 'updateTicket' | 'kevinHold'>;
  now: () => Date;
}

const RELIST_AFTER_MS = 24 * 60 * 60_000;

function listedSince(db: DatabaseSync, ticket: StartQuestion, since: string): boolean {
  return db
    .prepare("SELECT 1 AS hit FROM events WHERE kind = 'ticket_start' AND ticket = ? AND json_extract(payload, '$.state') = ? AND json_extract(payload, '$.request') = ? AND ts >= ? AND ts >= COALESCE((SELECT MAX(started_at) FROM runs WHERE runs.ticket = events.ticket), '') LIMIT 1")
    .get(ticket.id, TOLD_KEVIN_STATE, ticket.fingerprint, since) !== undefined;
}

function unlisted(db: DatabaseSync, project: string, tickets: readonly StartQuestion[], now: Date): StartQuestion[] {
  const open = openListedTickets(db, typedStartRef(project), UNANSWERED_STATES);
  if (open.length > 0) return tickets.filter((ticket) => !open.includes(ticket.id) || !listedSince(db, ticket, ''));
  const since = new Date(now.getTime() - RELIST_AFTER_MS).toISOString();
  return tickets.filter((ticket) => !listedSince(db, ticket, since));
}

export interface TicketStartGate {
  status(ticket: WorkbenchTicket): Promise<StartStatus>;
  ask(ticket: string, fingerprint: string): Promise<void>;
  applyAnswers(): Promise<void>;
  deniedOrWaitingAtKeg(ticket: string): Promise<boolean>;
  askForTypedStarts(project: string, tickets: readonly StartQuestion[]): Promise<void>;
}

export function createTicketStartGate(deps: TicketStartGateDeps): TicketStartGate {
  const { db, redactor, keg, workbench, now } = deps;

  function logError(stage: string, ticket: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(db, redactor, { actor: STARTS_ACTOR, kind: 'error', ticket, payload: { stage, message } });
  }

  function startButtons(tickets: readonly StartQuestion[]): NoticeButton[] {
    return tickets.flatMap(({ id, fingerprint }) => offerStartButtons(db, redactor, STARTS_ACTOR, { ticket: id, fingerprint }, tickets.length === 1 ? START_NOW_OPTION : `${START_NOW_OPTION}: ${id}`));
  }

  function logStart(ticket: string, id: string, state: string, decidedBy?: string): void {
    const payload = { request: id, state, ...(decidedBy === undefined ? {} : { decidedBy }) };
    appendEvent(db, redactor, { actor: STARTS_ACTOR, kind: 'ticket_start', ticket, payload });
  }

  async function readOpen(row: TicketStartRow): Promise<TicketStart | undefined> {
    let start: TicketStart;
    try {
      start = await keg.get(row.id);
    } catch (error) {
      if (!isStartNotFound(error)) throw error;
      closeTicketStart(db, row.id, now());
      return undefined;
    }
    if (start.ticket !== row.ticket || start.fingerprint !== row.fingerprint) throw new Error(`keg request ${row.id} no longer matches what Bullpen asked`);
    if (start.state !== 'superseded') return start;
    closeTicketStart(db, row.id, now());
    return undefined;
  }

  async function applyDenial(row: TicketStartRow, decidedBy: string | undefined): Promise<void> {
    const ticket = await workbench.getTicket(row.ticket);
    const blocks = ticket.status === READY_STATUS && ticketFingerprint(ticket) === row.fingerprint;
    if (blocks) {
      const write = (blocker: Record<string, unknown>): Promise<unknown> => workbench.updateTicket(ticket.id, ticket.version, { status: 'blocked', blocker });
      await recordKevinHold({ kevinHold: workbench.kevinHold, write, ticketId: ticket.id, reason: START_DENIED_REASON, action: DENIED_ACTION });
    }
    closeTicketStart(db, row.id, now());
    logStart(row.ticket, row.id, blocks ? 'denied' : 'denied_ticket_changed', decidedBy);
  }

  async function applyAnswer(row: TicketStartRow): Promise<void> {
    const start = await readOpen(row);
    if (start?.state === 'denied') await applyDenial(row, start.decidedBy);
    if (start?.state !== 'approved') return;
    markTicketStartApproved(db, row.id);
    logStart(row.ticket, row.id, 'approved', start.decidedBy);
  }

  async function findUnrecorded(ticket: string, fingerprint: string): Promise<TicketStart | undefined> {
    const latest = (await keg.list()).items.find((start) => start.ticket === ticket && start.fingerprint === fingerprint);
    if (latest === undefined || latest.state === 'superseded' || isTicketStartRecorded(db, latest.id)) return undefined;
    return latest;
  }

  return {
    async status(ticket) {
      const row = findOpenTicketStart(db, ticket.id, ticketFingerprint(ticket));
      if (row === undefined) return 'unasked';
      try {
        const start = await readOpen(row);
        if (start === undefined) return 'unasked';
        if (start.state !== 'approved') return 'waiting';
        return mayBeKegsOwnRule(ticket, start) ? 'auto_approved' : 'approved';
      } catch (error) {
        logError('ticket_start_read', ticket.id, error);
        return 'unavailable';
      }
    },
    async ask(ticket, fingerprint) {
      try {
        const found = await findUnrecorded(ticket, fingerprint);
        const start = found ?? (await keg.request(ticket, fingerprint));
        recordTicketStart(db, start, now());
        logStart(ticket, start.id, 'asked');
        if (found !== undefined) await applyAnswer(found);
      } catch (error) {
        if (!isStartPending(error)) logError('ticket_start_ask', ticket, error);
      }
    },
    async applyAnswers() {
      for (const row of listUnansweredTicketStarts(db)) {
        try {
          await applyAnswer(row);
        } catch (error) {
          logError('ticket_start_answer', row.ticket, error);
        }
      }
    },
    async deniedOrWaitingAtKeg(ticket) {
      try {
        return (await keg.list()).items.some((start) => start.ticket === ticket && (start.state === 'denied' || start.state === 'pending'));
      } catch (error) {
        logError('ticket_start_list', ticket, error);
        return true;
      }
    },
    async askForTypedStarts(project, tickets) {
      const untold = unlisted(db, project, tickets, now());
      if (untold.length === 0) return;
      try {
        if (await deps.notify({ ...typedStartNotice(project, tickets), buttons: startButtons(tickets) }) === 'deduped') return;
        for (const ticket of tickets) logStart(ticket.id, ticket.fingerprint, TOLD_KEVIN_STATE);
      } catch (error) {
        logError('ticket_start_telegram', project, error);
      }
    },
  };
}

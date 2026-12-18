import type { DatabaseSync } from 'node:sqlite';
import { isStartNotFound, isStartPending } from './clients/keg-ticket-starts.js';
import type { KegTicketStartsClient, TicketStart } from './clients/keg-ticket-starts.js';
import type { WorkbenchClient, WorkbenchTicket } from './clients/workbench.js';
import { hasOpenCodeRunGrant, recordCodeRunGrant } from './store/code-run-grants.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';
import { closeTicketStart, findOpenTicketStart, isTicketStartRecorded, listUnansweredTicketStarts, markTicketStartApproved, recordTicketStart } from './store/ticket-starts.js';
import type { TicketStartRow } from './store/ticket-starts.js';
import { ticketFingerprint } from './triage/approval.js';

/**
 * BULLPEN-74: a ticket of a protected project (dispatch-authority.ts) starts only after Kevin approves it in
 * keg-stamper, or when he asks for it in his own Telegram turn. The approval is read from Keg by request id before
 * every start, never from a comment, the ticket's status or model text. It covers the ticket's text: an edit to the
 * title, description or acceptance needs a new one, while an interrupted run does not.
 * Nothing here throws: a failure is logged and means "not approved".
 * BULLPEN-175: Kevin's tap granting a code run (src/store/code-run-grants.ts) also approves the start of the ticket's
 * text it covers, until a run uses the grant up.
 */

/**
 * - approved: Kevin approved the ticket as it reads now;
 * - unasked: no open request covers this text;
 * - waiting: Kevin has not answered, or his denial is not applied yet;
 * - unavailable: Keg could not say.
 */
export type StartStatus = 'approved' | 'unasked' | 'waiting' | 'unavailable';

export const START_UNAPPROVED_REASON = 'tickets in protected projects start only after Kevin approves them in keg-stamper, which Bullpen asks for by itself, or when he asks for the start in Telegram';
/** Run outcome: the ticket's text changed between Kevin's approval and the claim, so it was handed back unworked. */
export const START_TEXT_CHANGED_OUTCOME = 'start_text_changed';
export const START_DENIED_REASON = 'Denied by Kevin in keg-stamper';

const DENIED_BLOCKER = {
  cause: 'user_input',
  reason: START_DENIED_REASON,
  resolution: { owner: 'user', action: 'Move the ticket back to Ready to be asked again' },
};
const READY_STATUS = 'ready';
const STARTS_ACTOR = 'ticket-starts';

export interface TicketStartGateDeps {
  db: DatabaseSync;
  redactor: Redactor;
  keg: KegTicketStartsClient;
  workbench: Pick<WorkbenchClient, 'getTicket' | 'updateTicket'>;
  now: () => Date;
}

export interface TicketStartGate {
  status(ticket: WorkbenchTicket): Promise<StartStatus>;
  /** Asks Kevin about one ticket. While another ticket of the project is waiting for his answer, nothing is asked. */
  ask(ticket: string, fingerprint: string): Promise<void>;
  /** Reads Kevin's new answers; a denied ticket that is still Ready with the same text becomes Blocked, once per denial. */
  applyAnswers(): Promise<void>;
}

/** What a code-run grant (BULLPEN-175) records: the ticket as it reads now, its Bullpen project and the paths it names. */
export interface CodeRunGrantInput {
  ticket: Pick<WorkbenchTicket, 'id' | 'title' | 'description' | 'acceptance'>;
  project: string;
  paths: string[];
  askEventId: number;
}

/**
 * BULLPEN-175: records Kevin's single-use code-run grant for the ticket's current text, which also approves that text's
 * start (status above). Injected from src/app.ts into the ticket answer handler, the only caller.
 */
export function grantCodeRunStart(db: DatabaseSync, input: CodeRunGrantInput, now: Date): void {
  recordCodeRunGrant(db, { ticket: input.ticket.id, project: input.project, fingerprint: ticketFingerprint(input.ticket), paths: input.paths }, input.askEventId, now);
}

export function createTicketStartGate(deps: TicketStartGateDeps): TicketStartGate {
  const { db, redactor, keg, workbench, now } = deps;

  function logError(stage: string, ticket: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    appendEvent(db, redactor, { actor: STARTS_ACTOR, kind: 'error', ticket, payload: { stage, message } });
  }

  function logStart(ticket: string, id: string, state: string): void {
    appendEvent(db, redactor, { actor: STARTS_ACTOR, kind: 'ticket_start', ticket, payload: { request: id, state } });
  }

  /** The request as Keg has it now; undefined (and the row closed) when it can no longer be answered. */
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

  async function applyDenial(row: TicketStartRow): Promise<void> {
    const ticket = await workbench.getTicket(row.ticket);
    const blocks = ticket.status === READY_STATUS && ticketFingerprint(ticket) === row.fingerprint;
    if (blocks) await workbench.updateTicket(ticket.id, ticket.version, { status: 'blocked', blocker: DENIED_BLOCKER });
    closeTicketStart(db, row.id, now());
    logStart(row.ticket, row.id, blocks ? 'denied' : 'denied_ticket_changed');
  }

  async function applyAnswer(row: TicketStartRow): Promise<void> {
    const start = await readOpen(row);
    if (start?.state === 'denied') await applyDenial(row);
    if (start?.state !== 'approved') return;
    markTicketStartApproved(db, row.id);
    logStart(row.ticket, row.id, 'approved');
  }

  /**
   * Keg messages Kevin before it answers the POST, so a POST that timed out may have made a request Bullpen never
   * recorded. Found here, its answer counts (a denial above all) and Kevin is not asked twice.
   */
  async function findUnrecorded(ticket: string, fingerprint: string): Promise<TicketStart | undefined> {
    const latest = (await keg.list()).find((start) => start.ticket === ticket && start.fingerprint === fingerprint);
    if (latest === undefined || latest.state === 'superseded' || isTicketStartRecorded(db, latest.id)) return undefined;
    return latest;
  }

  return {
    async status(ticket) {
      if (hasOpenCodeRunGrant(db, ticket.id, ticketFingerprint(ticket))) return 'approved';
      const row = findOpenTicketStart(db, ticket.id, ticketFingerprint(ticket));
      if (row === undefined) return 'unasked';
      try {
        const start = await readOpen(row);
        if (start === undefined) return 'unasked';
        return start.state === 'approved' ? 'approved' : 'waiting';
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
  };
}

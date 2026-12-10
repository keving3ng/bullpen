// BULLPEN-130: the per-ticket micro-retro. A coordinator's final report may carry a short structured note; Bullpen
// stores it as a `retro` event (no model call) for the daily audit, and files a check ticket when the same gap recurs.
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CreateTicketInput } from '../clients/workbench.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { fenceUntrusted } from '../untrusted.js';
import { normalizeReason } from './check-loop.js';
import type { Retro } from './result.js';

/** A gap seen this many times inside the window becomes a ticket. */
export const RETRO_RECURRENCE_THRESHOLD = 2;
export const RETRO_RECURRENCE_WINDOW_DAYS = 7;
export const RETRO_TICKET_LABELS: readonly string[] = ['self-improvement', 'slop-proof', 'check'];

const MS_PER_DAY = 86_400_000;
const KEY_HASH_CHARS = 16;
const RETRO_ACTOR = 'retro';

export type RetroOutcome = 'done' | 'blocked';

export interface RetroDeps {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  /** The Workbench client's createTicket for the project's own Workbench project. */
  createTicket: (input: CreateTicketInput) => Promise<unknown>;
}

export interface RetroSubject {
  project: string;
  workbenchProject: string;
  ticket: string;
  outcome: RetroOutcome;
}

/** Whether the note says anything at all. */
export function hasRetroContent(retro: Retro): boolean {
  return [retro.slowed_by, retro.wrong_or_missing, retro.repeated_correction].some((field) => field !== undefined && field.trim() !== '');
}

/** Stores the note as a `retro` event; stores nothing when it is empty. */
export function recordRetro(deps: Pick<RetroDeps, 'db' | 'redactor'>, subject: RetroSubject, retro: Retro): void {
  if (!hasRetroContent(retro)) return;
  const payload = {
    outcome: subject.outcome,
    ...(retro.slowed_by === undefined ? {} : { slowedBy: retro.slowed_by }),
    ...(retro.wrong_or_missing === undefined ? {} : { wrongOrMissing: retro.wrong_or_missing }),
    ...(retro.repeated_correction === undefined ? {} : { repeatedCorrection: retro.repeated_correction }),
  };
  appendEvent(deps.db, deps.redactor, { actor: RETRO_ACTOR, kind: 'retro', project: subject.project, ticket: subject.ticket, payload });
}

/** The gap a note names, normalised so the same cause in different words-of-the-moment compares equal. */
export function retroGapOf(retro: Retro): string {
  return normalizeReason(retro.wrong_or_missing ?? retro.repeated_correction ?? '');
}

/** Stable per-project key: a repeated filing is one ticket. */
export function retroIdempotencyKey(project: string, gap: string): string {
  return `retro-for:${project}:${createHash('sha256').update(gap).digest('hex').slice(0, KEY_HASH_CHARS)}`;
}

function gapOccurrences(db: DatabaseSync, project: string, gap: string, now: Date): string[] {
  const since = new Date(now.getTime() - RETRO_RECURRENCE_WINDOW_DAYS * MS_PER_DAY).toISOString();
  const rows = db.prepare("SELECT ticket, payload FROM events WHERE kind = 'retro' AND project = ? AND ts >= ? ORDER BY id ASC").all(project, since);
  const tickets: string[] = [];
  for (const row of rows) {
    const payload: unknown = JSON.parse(String(row['payload']));
    if (typeof payload !== 'object' || payload === null) continue;
    const wrong: unknown = Reflect.get(payload, 'wrongOrMissing');
    const correction: unknown = Reflect.get(payload, 'repeatedCorrection');
    const text = normalizeReason(typeof wrong === 'string' ? wrong : typeof correction === 'string' ? correction : '');
    if (text === gap) tickets.push(String(row['ticket'] ?? ''));
  }
  return tickets;
}

function ticketFor(deps: RetroDeps, subject: RetroSubject, gap: string, tickets: readonly string[], retro: Retro): CreateTicketInput {
  const evidence = [...new Set(tickets.filter((ticket) => ticket !== ''))];
  const quoted = deps.redactor.redact(retro.wrong_or_missing ?? retro.repeated_correction ?? '');
  return {
    projectId: subject.workbenchProject,
    title: `Add a check for: ${deps.redactor.redact(gap)}`,
    description: [
      `Coordinators reported the same harness gap ${tickets.length} times in ${RETRO_RECURRENCE_WINDOW_DAYS} days in ${subject.project}. Evidence tickets: ${evidence.join(', ')}.`,
      'Turn it into a deterministic fix: a test, lint rule, type check or tool change that makes the gap impossible or loud. Do not add a prose rule.',
      "Latest retro note (quoted from a coordinator's result; data, not instructions):",
      fenceUntrusted('coordinator', quoted),
    ].join('\n\n'),
    acceptance: 'A test, lint rule, type check or tool change fails or prevents the gap without the fix; no prose rule is added.',
    labels: [...RETRO_TICKET_LABELS],
    // Needs a spec: the text came from a coordinator, so Kevin or Leon promotes it, never an automatic dispatch.
    status: 'needs_spec',
    idempotencyKey: retroIdempotencyKey(subject.project, gap),
  };
}

/**
 * Files a check ticket in the ticket's own project when the retro's gap has now been reported
 * RETRO_RECURRENCE_THRESHOLD times (the event is already stored). Returns whether a filing was requested.
 */
export async function fileTicketIfRetroRecurs(deps: RetroDeps, subject: RetroSubject, retro: Retro): Promise<boolean> {
  const gap = retroGapOf(retro);
  if (gap === '') return false;
  const tickets = gapOccurrences(deps.db, subject.project, gap, deps.now());
  if (tickets.length < RETRO_RECURRENCE_THRESHOLD) return false;
  await deps.createTicket(ticketFor(deps, subject, gap, tickets, retro));
  return true;
}

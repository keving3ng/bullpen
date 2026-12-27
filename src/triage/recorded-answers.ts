import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchComment } from '../clients/workbench.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { withoutMachineWording } from './machine-notes.js';
import { REFUSAL_COMMENT_PREFIX } from '../release/refusal-report.js';
import { ticketTextFingerprint } from './select.js';
import type { TriageCandidate } from './select.js';

export const RECORDED_ANSWER_AUTHORS: ReadonlySet<string> = new Set(['claude-mac']);
const ANSWER_PATTERN = /^\s*(?:Coordinator reports that )?Kevin\s+(?:(?:has\s+)?(?:approved|chose)\s+(?:option\b|["“(])|answered\b[^.\n?]*\bwith\s+["“]approved["”])/i;
const TAKEN_BACK = /\b(withdr(?:aw|ew)(?:s|n|ing|al)?|retract(?:s|ed|ing|ion)?|revok(?:e|es|ed|ing)|revers(?:e|es|ed|ing|al)|reopen(?:s|ed|ing)?|rescind(?:s|ed|ing)?|overturn(?:s|ed)?|no longer|not approved|ask again|changed (?:his|their) mind|still needs)\b/i;
const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/gi;
const NOT_AN_ANSWER = /\b(not|no|never|until|unless|if|whether|maybe|pending|waiting|wait|park|parked|parking|cancel|hold|against)\b|n['’]t\b|\?/i;
const SENTENCE_BREAK = /(?<=[.?!])\s+|\n+/;
const EVERY_COMMENT = Number.MAX_SAFE_INTEGER;

function isAnswerSentence(sentence: string, ticketId: string): boolean {
  const namesAnother = (sentence.match(TICKET_ID) ?? []).some((id) => id.toUpperCase() !== ticketId.toUpperCase());
  return ANSWER_PATTERN.test(sentence) && !NOT_AN_ANSWER.test(sentence) && !namesAnother;
}

type AuthorBelievable = (comment: WorkbenchComment) => boolean;

function isWholeAndUnconditional(comment: WorkbenchComment): boolean {
  if (comment.incomplete === true || comment.takeBackOnly === true) return false;
  return !comment.body.startsWith(REFUSAL_COMMENT_PREFIX) && !NOT_AN_ANSWER.test(comment.aside ?? '');
}

export function hasRecordedAnswer(comments: readonly WorkbenchComment[], ticketId: string, authorBelievable: AuthorBelievable): boolean {
  if (comments.some((comment) => TAKEN_BACK.test(`${withoutMachineWording(comment)}\n${comment.aside ?? ''}`))) return false;
  const trusted = comments.filter((comment) => RECORDED_ANSWER_AUTHORS.has(comment.actor) && isWholeAndUnconditional(comment) && authorBelievable(comment));
  return trusted.some((comment) => comment.body.split(SENTENCE_BREAK).some((sentence) => isAnswerSentence(sentence, ticketId)));
}

export async function withoutRecordedAnswers(
  deps: { db: DatabaseSync; redactor: Redactor; workbench: Pick<WorkbenchClient, 'listComments'> },
  candidates: readonly TriageCandidate[],
  triaged: ReadonlySet<string>,
  needsProvenance: (candidate: TriageCandidate) => boolean,
  authorBelievable: AuthorBelievable,
): Promise<TriageCandidate[]> {
  const kept: TriageCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.ticket.status !== 'ready' || triaged.has(candidate.ticket.id.toUpperCase()) || needsProvenance(candidate)) {
      kept.push(candidate);
      continue;
    }
    const fingerprint = ticketTextFingerprint(candidate.ticket);
    const skippedAt = skippedFingerprint(deps.db, candidate.ticket.id);
    const rewritten = skippedAt !== undefined && skippedAt !== fingerprint;
    if (rewritten || !(await readsAsAnswered(deps, candidate.ticket.id, authorBelievable))) {
      kept.push(candidate);
      continue;
    }
    if (skippedAt === undefined) recordSkip(deps, candidate.ticket.id, fingerprint);
  }
  return kept;
}

const SKIP_REASON = 'recorded_answer';

function skippedFingerprint(db: DatabaseSync, ticketId: string): string | undefined {
  const row = db
    .prepare("SELECT json_extract(payload, '$.textFingerprint') AS fingerprint FROM events WHERE kind = 'triage_skipped' AND ticket = ? AND json_extract(payload, '$.reason') = ? ORDER BY id ASC LIMIT 1")
    .get(ticketId, SKIP_REASON);
  return row === undefined ? undefined : String(row['fingerprint']);
}

function recordSkip(deps: { db: DatabaseSync; redactor: Redactor }, ticketId: string, textFingerprint: string): void {
  appendEvent(deps.db, deps.redactor, { actor: 'triage', kind: 'triage_skipped', ticket: ticketId, payload: { ticket: ticketId, reason: SKIP_REASON, textFingerprint } });
}

async function readsAsAnswered(deps: { db: DatabaseSync; redactor: Redactor; workbench: Pick<WorkbenchClient, 'listComments'> }, ticketId: string, authorBelievable: AuthorBelievable): Promise<boolean> {
  try {
    return hasRecordedAnswer(await deps.workbench.listComments(ticketId, EVERY_COMMENT, { refusedWrites: true }), ticketId, authorBelievable);
  } catch (error) {
    appendEvent(deps.db, deps.redactor, { actor: 'triage', kind: 'error', payload: { stage: 'recorded_answers', ticket: ticketId, message: error instanceof Error ? error.message : String(error) } });
    return false;
  }
}

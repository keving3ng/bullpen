import type { DatabaseSync } from 'node:sqlite';
import { normalizeReason } from './check-loop.js';

/**
 * BULLPEN-127: a reviewer deadlock is the same safety-reviewer finding blocking the same ticket twice. The coordinator
 * then splits the change or narrows the ticket (it never hands Kevin the tie-break), and the check-loop ticket
 * (BULLPEN-115) already records the recurring cause. Only a finding in the security core still goes to Kevin.
 * Read-only over the event log; used only when BULLPEN_ACT_THEN_TELL=on.
 */

/** Blocked rounds on the same finding that make a deadlock. */
export const DEADLOCK_ROUNDS = 2;
const REVIEWER_PATTERN = /\breviewer\b/i;
/** The security core (INFRA-124): a finding that touches it is Kevin's, deadlocked or not. */
const SECURITY_CORE_PATTERN = /\b(security|approval|approvals|dispatch authority|auth|authentication|secret|secrets|vault|token|credential|credentials|release gate|keg control plane|instruction file|agent instructions)\b/i;

export interface ReviewerDeadlock {
  rounds: number;
  finding: string;
  securityCore: boolean;
}

/** The ticket's reviewer deadlock, or undefined. Rounds are `blocked` events whose reason names the reviewer and shares the latest one's normalised first line. */
export function reviewerDeadlockOf(db: DatabaseSync, ticket: string): ReviewerDeadlock | undefined {
  const rows = db.prepare("SELECT payload FROM events WHERE kind = 'blocked' AND ticket = ? ORDER BY id DESC").all(ticket);
  const reasons: string[] = [];
  for (const row of rows) {
    const payload: unknown = JSON.parse(String(row['payload']));
    const reason = typeof payload === 'object' && payload !== null ? Reflect.get(payload, 'reason') : undefined;
    if (typeof reason === 'string' && REVIEWER_PATTERN.test(reason)) reasons.push(reason);
  }
  const latest = reasons[0];
  if (latest === undefined) return undefined;
  const finding = normalizeReason(latest);
  const rounds = reasons.filter((reason) => normalizeReason(reason) === finding).length;
  if (rounds < DEADLOCK_ROUNDS) return undefined;
  return { rounds, finding, securityCore: reasons.some((reason) => SECURITY_CORE_PATTERN.test(reason)) };
}

/** What ask_kevin says instead of sending the question; undefined when the question may go. */
export function deadlockAskRefusal(db: DatabaseSync, ticket: string): string | undefined {
  const deadlock = reviewerDeadlockOf(db, ticket);
  if (deadlock === undefined || deadlock.securityCore) return undefined;
  return `not sent: the reviewer has blocked ${ticket} on the same finding ${deadlock.rounds} times. Do not hand Kevin the tie-break: the check-ticket loop records the cause, and the coordinator splits the change (the blocked part ships separately or waits, the rest ships) or narrows the ticket's scope and files the rest. Only a finding in the security core is asked.`;
}

/** The extra coordinator prompt lines for a ticket the reviewer has blocked on the same finding already; empty otherwise. */
export function deadlockPromptNote(db: DatabaseSync, ticket: string): string {
  const deadlock = reviewerDeadlockOf(db, ticket);
  if (deadlock === undefined || deadlock.securityCore) return '';
  return `\n## Reviewer deadlock\nThe reviewer has blocked this ticket ${deadlock.rounds} times on the same finding. Do not try the same fix again and do not ask Kevin. Split the change: ship the part the reviewer did not block, and leave the blocked part as its own follow-up named in your result summary (or, if the finding is about this ticket's own scope, narrow the scope and name the rest as follow-up work). Report the shipped part as done.\n`;
}

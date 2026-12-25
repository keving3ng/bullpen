import type { DatabaseSync } from 'node:sqlite';
import { normalizeReason } from './check-loop.js';

export const DEADLOCK_ROUNDS = 2;
const REVIEWER_PATTERN = /\breviewer\b/i;
const SECURITY_CORE_PATTERN = /\b(security|approval|approvals|dispatch authority|auth|authentication|secret|secrets|vault|token|credential|credentials|release gate|keg control plane|instruction file|agent instructions)\b/i;

export interface ReviewerDeadlock {
  rounds: number;
  finding: string;
  securityCore: boolean;
}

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

export function deadlockAskRefusal(db: DatabaseSync, ticket: string): string | undefined {
  const deadlock = reviewerDeadlockOf(db, ticket);
  if (deadlock === undefined || deadlock.securityCore) return undefined;
  return `not sent: the reviewer has blocked ${ticket} on the same finding ${deadlock.rounds} times. Do not hand Kevin the tie-break: the check-ticket loop records the cause, and the coordinator splits the change (the blocked part ships separately or waits, the rest ships) or narrows the ticket's scope and files the rest. Only a finding in the security core is asked.`;
}

export function deadlockPromptNote(db: DatabaseSync, ticket: string): string {
  const deadlock = reviewerDeadlockOf(db, ticket);
  if (deadlock === undefined || deadlock.securityCore) return '';
  return `\n## Reviewer deadlock\nThe reviewer has blocked this ticket ${deadlock.rounds} times on the same finding. Do not try the same fix again and do not ask Kevin. Split the change: ship the part the reviewer did not block, and leave the blocked part as its own follow-up named in your result summary (or, if the finding is about this ticket's own scope, narrow the scope and name the rest as follow-up work). Report the shipped part as done.\n`;
}

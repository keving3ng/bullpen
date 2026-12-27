import type { DatabaseSync } from 'node:sqlite';
import type { LabelledTicket } from '../clients/workbench.js';
import { inTransaction } from '../store/transaction.js';
import { readFinding } from './findings-lifecycle.js';

export const FIX_TICKET_LABEL = 'pattern-fix';
const NAMED_FINDING = /AF-[0-9a-f]{10}/g;

function unlink(db: DatabaseSync, ticket: string): void {
  const linked = db.prepare('DELETE FROM audit_finding_fixes WHERE ticket = ? RETURNING finding_id').all(ticket);
  const reopenOrphan = db.prepare(
    "UPDATE audit_findings SET state = CASE WHEN reopens > 0 THEN 'reopened' ELSE 'open' END "
      + "WHERE id = ? AND state = 'handled' AND NOT EXISTS (SELECT 1 FROM audit_finding_fixes WHERE finding_id = audit_findings.id)",
  );
  for (const row of linked) reopenOrphan.run(String(row['finding_id']));
}

function link(db: DatabaseSync, findingId: string, ticket: string, fixedAt: string | null): void {
  const known = db.prepare('SELECT 1 FROM audit_finding_fixes WHERE finding_id = ? AND ticket = ?').get(findingId, ticket) !== undefined;
  db.prepare(
    'INSERT INTO audit_finding_fixes (finding_id, ticket, fixed_at) VALUES (?, ?, ?) '
      + 'ON CONFLICT (finding_id, ticket) DO UPDATE SET fixed_at = excluded.fixed_at',
  ).run(findingId, ticket, fixedAt);
  if (!known) db.prepare("UPDATE audit_findings SET state = 'handled' WHERE id = ?").run(findingId);
}

function linkTicket(db: DatabaseSync, ticket: LabelledTicket): void {
  if (ticket.status === 'cancelled') {
    unlink(db, ticket.id);
    return;
  }
  const fixedAt = ticket.status === 'done' && ticket.completedAt !== undefined ? new Date(ticket.completedAt).toISOString() : null;
  for (const findingId of new Set(ticket.description.match(NAMED_FINDING))) {
    if (readFinding(db, findingId) !== undefined) link(db, findingId, ticket.id, fixedAt);
  }
}

export function linkFixTickets(db: DatabaseSync, tickets: readonly LabelledTicket[]): void {
  inTransaction(db, () => {
    for (const ticket of tickets) linkTicket(db, ticket);
  });
}

import type { DatabaseSync } from 'node:sqlite';
import type { LabelledTicket } from '../clients/workbench.js';
import { inTransaction } from '../store/transaction.js';
import { hasTrustedCreator } from '../trusted-start.js';
import { readFinding } from './findings-lifecycle.js';

export const FIX_TICKET_LABEL = 'pattern-fix';
const NAMED_FINDING = /AF-[0-9a-f]{10}/g;

interface FixLink {
  findingId: string;
  ticket: string;
  fixedAt: string | null;
}

function isTrusted(ticket: LabelledTicket): boolean {
  if (!hasTrustedCreator(ticket)) return false;
  const { textEditedBy, textEditedByAuthenticated, projectId } = ticket;
  return textEditedBy === undefined
    || hasTrustedCreator({ createdBy: textEditedBy, createdByAuthenticated: textEditedByAuthenticated === true, projectId });
}

function linksOf(db: DatabaseSync, ticket: LabelledTicket, projects: ReadonlySet<string>): FixLink[] {
  if (ticket.status === 'cancelled' || !projects.has(ticket.projectId) || !isTrusted(ticket)) return [];
  if (ticket.status === 'done' && ticket.completedAt === undefined) return [];
  const fixedAt = ticket.status === 'done' && ticket.completedAt !== undefined ? new Date(ticket.completedAt).toISOString() : null;
  return [...new Set(ticket.description.match(NAMED_FINDING))]
    .filter((findingId) => readFinding(db, findingId) !== undefined)
    .map((findingId) => ({ findingId, ticket: ticket.id, fixedAt }));
}

function keyOf(findingId: string, ticket: string): string {
  return `${findingId} ${ticket}`;
}

function removeUnnamed(db: DatabaseSync, named: ReadonlySet<string>): void {
  const remove = db.prepare('DELETE FROM audit_finding_fixes WHERE finding_id = ? AND ticket = ?');
  for (const row of db.prepare('SELECT finding_id, ticket FROM audit_finding_fixes WHERE fixed_at IS NULL').all()) {
    const findingId = String(row['finding_id']);
    const ticket = String(row['ticket']);
    if (!named.has(keyOf(findingId, ticket))) remove.run(findingId, ticket);
  }
  db.prepare(
    "UPDATE audit_findings SET state = CASE WHEN reopens > 0 THEN 'reopened' ELSE 'open' END "
      + "WHERE state = 'handled' AND NOT EXISTS (SELECT 1 FROM audit_finding_fixes WHERE finding_id = audit_findings.id)",
  ).run();
}

function save(db: DatabaseSync, { findingId, ticket, fixedAt }: FixLink): void {
  const known = db.prepare('SELECT fixed_at FROM audit_finding_fixes WHERE finding_id = ? AND ticket = ?').get(findingId, ticket);
  const changedSinceDone = known !== undefined && known['fixed_at'] !== null && known['fixed_at'] !== fixedAt;
  db.prepare(
    'INSERT INTO audit_finding_fixes (finding_id, ticket, fixed_at) VALUES (?, ?, ?) '
      + 'ON CONFLICT (finding_id, ticket) DO UPDATE SET fixed_at = excluded.fixed_at',
  ).run(findingId, ticket, fixedAt);
  if (known === undefined || changedSinceDone) db.prepare("UPDATE audit_findings SET state = 'handled' WHERE id = ?").run(findingId);
}

export function linkFixTickets(db: DatabaseSync, tickets: readonly LabelledTicket[], projects: ReadonlySet<string>): void {
  inTransaction(db, () => {
    const links = tickets.flatMap((ticket) => linksOf(db, ticket, projects));
    removeUnnamed(db, new Set(links.map((link) => keyOf(link.findingId, link.ticket))));
    for (const link of links) save(db, link);
  });
}

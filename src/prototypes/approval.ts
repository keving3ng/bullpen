/**
 * Kevin's tap covers the first-version tickets only as Bullpen filed them from the approved brief: if one was edited
 * since (by Leon, a coordinator's output or anyone), it no longer starts by itself.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { findPrototype, findPrototypeTicket, prototypeTicketFingerprint } from '../store/prototypes.js';
import { ticketFingerprint } from '../triage/approval.js';

export const PROTOTYPE_EDITED_REASON = 'this first-version ticket no longer reads as the brief Kevin approved; Kevin must start it himself';

export function refuseEditedPrototypeTicket(db: DatabaseSync, ticket: WorkbenchTicket): string | undefined {
  const filed = findPrototypeTicket(db, ticket.id);
  if (filed === undefined || findPrototype(db, filed.name) === undefined) return undefined;
  return prototypeTicketFingerprint(db, ticket.id) === ticketFingerprint(ticket) ? undefined : PROTOTYPE_EDITED_REASON;
}

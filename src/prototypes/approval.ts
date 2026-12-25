import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from '../clients/workbench.js';
import { findPrototype, findPrototypeTicket } from '../store/prototypes.js';
import { ticketFingerprint } from '../triage/approval.js';

export const PROTOTYPE_EDITED_REASON = 'this first-version ticket no longer reads as the brief Kevin approved; Kevin must start it himself';

export const PROTOTYPE_OTHER_BRIEF_REASON = 'this first-version ticket was filed from a brief Keg no longer holds as approved; Kevin must start it himself';

export function refuseEditedPrototypeTicket(db: DatabaseSync, ticket: WorkbenchTicket): string | undefined {
  const filed = findPrototypeTicket(db, ticket.id);
  if (filed === undefined) return undefined;
  const prototype = findPrototype(db, filed.name);
  const approved = prototype?.state === 'active' && prototype.briefHash !== undefined && filed.briefHash === prototype.briefHash;
  if (!approved) return PROTOTYPE_OTHER_BRIEF_REASON;
  return filed.fingerprint === ticketFingerprint(ticket) ? undefined : PROTOTYPE_EDITED_REASON;
}

import type { WorkbenchTicket } from '../clients/workbench.js';

export const DOCUMENT_DECISIONS = ['money', 'security_or_access', 'public_or_launch', 'product_direction', 'standing_approval', 'none'] as const;
export type DocumentDecision = (typeof DOCUMENT_DECISIONS)[number];

export function needsKevinsReview(declared: ReadonlyArray<DocumentDecision | undefined>): boolean {
  return declared.some((decision) => decision !== 'none');
}

const SECURITY_LABELS: readonly string[] = ['security', 'security-core'];

export function mayHoldSecurityWork(ticket: Pick<WorkbenchTicket, 'labels' | 'labelsUnreadable'> | undefined): boolean {
  if (ticket === undefined || ticket.labelsUnreadable === true) return true;
  return ticket.labels.some((label) => SECURITY_LABELS.includes(label.trim().toLowerCase()));
}

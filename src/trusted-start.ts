import type { WorkbenchTicket } from './clients/workbench.js';

export const TRUSTED_START_CREATORS: readonly string[] = ['human', 'claude-mac'];
export const HUMAN_HELD_LABELS: readonly string[] = ['human-step', 'human-only', 'human', 'security', 'security-core', 'design-choice', 'decision', 'hold', 'on-hold'];

export function hasHumanHold(ticket: Pick<WorkbenchTicket, 'labels' | 'labelsUnreadable'>): boolean {
  return ticket.labelsUnreadable === true || !Array.isArray(ticket.labels) || ticket.labels.some((label) => HUMAN_HELD_LABELS.includes(label.trim().toLowerCase()));
}

export function hasTrustedCreator(ticket: Pick<WorkbenchTicket, 'createdBy' | 'createdByAuthenticated' | 'projectId'>): boolean {
  const scoped = ticket.projectId === 'bench' && ticket.createdBy === 'codex-mac';
  return (scoped || TRUSTED_START_CREATORS.includes(ticket.createdBy)) && ticket.createdByAuthenticated === true;
}

export function hasTrustedText({ createdBy, textEditedBy, textEditedByAuthenticated }: Pick<WorkbenchTicket, 'createdBy' | 'textEditedBy' | 'textEditedByAuthenticated'>): boolean {
  return textEditedByAuthenticated === true && textEditedBy !== undefined && (textEditedBy === createdBy || TRUSTED_START_CREATORS.includes(textEditedBy));
}

export function isTrustedCreatorStart(ticket: Pick<WorkbenchTicket, 'createdBy' | 'createdByAuthenticated' | 'labels' | 'labelsUnreadable' | 'projectId' | 'heldForHuman'>): boolean {
  const heldByWorkbench = (ticket.heldForHuman ?? []).length > 0;
  return hasTrustedCreator(ticket) && !hasHumanHold(ticket) && !heldByWorkbench;
}

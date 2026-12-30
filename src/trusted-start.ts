import type { WorkbenchTicket } from './clients/workbench.js';

export const TRUSTED_START_CREATORS: readonly string[] = ['human', 'claude-mac'];
const KEG_RULE_CREATORS: readonly string[] = [...TRUSTED_START_CREATORS, 'bullpen-leon', 'codex-mac'];
export const HUMAN_HELD_LABELS: readonly string[] = ['human-step', 'human-only', 'human', 'security', 'security-core', 'design-choice', 'decision', 'hold', 'on-hold'];

type HoldFields = 'labels' | 'labelsUnreadable' | 'heldForHuman' | 'heldForHumanMissing';

export function hasHumanHold(ticket: Pick<WorkbenchTicket, HoldFields>): boolean {
  if (ticket.heldForHumanMissing === true || (ticket.heldForHuman ?? []).length > 0) return true;
  return ticket.labelsUnreadable === true || !Array.isArray(ticket.labels) || ticket.labels.some((label) => HUMAN_HELD_LABELS.includes(label.trim().toLowerCase()));
}

export function hasTrustedCreator(ticket: Pick<WorkbenchTicket, 'createdBy' | 'createdByAuthenticated' | 'projectId'>): boolean {
  const scoped = ticket.projectId === 'bench' && ticket.createdBy === 'codex-mac';
  return (scoped || TRUSTED_START_CREATORS.includes(ticket.createdBy)) && ticket.createdByAuthenticated === true;
}

export function hasKegRuleCreator({ createdBy, createdByAuthenticated }: Pick<WorkbenchTicket, 'createdBy' | 'createdByAuthenticated'>): boolean {
  return KEG_RULE_CREATORS.includes(createdBy) && createdByAuthenticated === true;
}

export function hasTrustedText({ createdBy, textEditedBy, textEditedByAuthenticated }: Pick<WorkbenchTicket, 'createdBy' | 'textEditedBy' | 'textEditedByAuthenticated'>): boolean {
  return textEditedByAuthenticated === true && textEditedBy !== undefined && (textEditedBy === createdBy || TRUSTED_START_CREATORS.includes(textEditedBy));
}

export function isTrustedCreatorStart(ticket: Pick<WorkbenchTicket, 'createdBy' | 'createdByAuthenticated' | 'projectId' | HoldFields>): boolean {
  return hasTrustedCreator(ticket) && !hasHumanHold(ticket);
}

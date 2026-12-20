import type { WorkbenchTicket } from './clients/workbench.js';

/**
 * BULLPEN-126: whether a protected project's ticket is one Keg approves without a tap (INFRA-123, keg_config/ticket_starts.py
 * auto_approval_rule): filed by Kevin, claude-mac or (for bench only) codex-mac, authenticated by Workbench, with no label that keeps it with
 * a human. This only decides whether Bullpen may ask for the start while another ticket waits; Keg alone approves, and a
 * ticket Keg does not auto-approve still waits for Kevin's tap. Keep both lists equal to Keg's.
 */
export const TRUSTED_START_CREATORS: readonly string[] = ['human', 'claude-mac'];
export const HUMAN_HELD_LABELS: readonly string[] = ['human-step', 'human-only', 'human', 'security', 'security-core', 'design-choice', 'decision', 'hold', 'on-hold'];

export function hasHumanHold(ticket: Pick<WorkbenchTicket, 'labels' | 'labelsUnreadable'>): boolean {
  return ticket.labelsUnreadable === true || !Array.isArray(ticket.labels) || ticket.labels.some((label) => HUMAN_HELD_LABELS.includes(label.trim().toLowerCase()));
}

export function isTrustedCreatorStart(ticket: Pick<WorkbenchTicket, 'createdBy' | 'createdByAuthenticated' | 'labels' | 'labelsUnreadable' | 'projectId'>): boolean {
  const scoped = ticket.projectId === 'bench' && ticket.createdBy === 'codex-mac';
  return (scoped || TRUSTED_START_CREATORS.includes(ticket.createdBy)) && ticket.createdByAuthenticated === true && !hasHumanHold(ticket);
}

import type { WorkbenchTicket } from './clients/workbench.js';

/**
 * BULLPEN-176: the Workbench label of a ticket handed off to Kevin's foreground (laptop) agent. Bullpen never claims,
 * dispatches, triages or unblocks a ticket that carries it (see refuseHumanOnlyTicket in src/dispatch-authority.ts).
 * Compared trimmed and case-insensitively.
 */
export const HANDOFF_LABEL = 'handoff:foreground';
export const HANDOFF_REASON = 'ticket is labelled handoff:foreground: it is handed off to Kevin\'s foreground agent, so Bullpen never claims or dispatches it';

/** True when the ticket carries HANDOFF_LABEL, in any project. */
export function isHandoffTicket(ticket: Pick<WorkbenchTicket, 'labels'>): boolean {
  return (ticket.labels ?? []).some((label) => label.trim().toLowerCase() === HANDOFF_LABEL);
}

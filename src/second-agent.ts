import type { TicketBlocker, TicketState, WorkbenchTicket } from './clients/workbench.js';

export const SECOND_AGENT_ACTION = 'A second agent on the Mac confirms it is live and reviewed, then closes it with agent_close';
const SECURITY_LABELS: readonly string[] = ['security', 'security-core'];
const INVISIBLE_CHARACTERS = /\p{Cf}/gu;
const WAITS_SECONDS = 365 * 24 * 60 * 60;
const MS_PER_SECOND = 1000;

export function isSecurityLabel(label: string): boolean {
  return SECURITY_LABELS.includes(label.normalize('NFKC').replace(INVISIBLE_CHARACTERS, '').trim().toLowerCase());
}

export function isSecurityTicket(ticket: Pick<WorkbenchTicket, 'labels' | 'labelsUnreadable'>): boolean {
  if (ticket.labelsUnreadable === true || ticket.labels === undefined) return true;
  return ticket.labels.some(isSecurityLabel);
}

export const FAILED_TESTS_WARNING = 'The last test run of this work failed. Check it before closing the ticket.';
export const UNREADABLE_TESTS_WARNING = 'Bullpen could not read the saved test result of this work. Check it before closing the ticket.';

export function secondAgentReason(commit: string | undefined, hasFailedTests: boolean): string {
  const named = commit === undefined ? '' : ` at commit ${commit}`;
  const reason = `Finished${named}. It is a security ticket, or its labels could not be read, so it waits for a second agent on the Mac to confirm it and close it. Nothing is needed from Kevin.`;
  return hasFailedTests ? `${reason} ${FAILED_TESTS_WARNING}` : reason;
}

export function secondAgentBlocker(reason: string, now: Date): Record<string, unknown> {
  const checkAfter = Math.floor(now.getTime() / MS_PER_SECOND) + WAITS_SECONDS;
  return { cause: 'verification', reason, check_after: checkAfter, resolution: { owner: 'agent', action: SECOND_AGENT_ACTION } };
}

export function waitsForSecondAgent(blocker: Pick<TicketBlocker, 'resolutionAction'> | undefined): boolean {
  return blocker?.resolutionAction === SECOND_AGENT_ACTION;
}

export const SECOND_CHECK_ACTION = 'Bullpen has a second agent check it against the live release';
const CHECK_EXPIRES_SECONDS = 7 * 24 * 60 * 60;

export function secondCheckBlocker(reason: string, now: Date): Record<string, unknown> {
  const checkAfter = Math.floor(now.getTime() / MS_PER_SECOND) + CHECK_EXPIRES_SECONDS;
  return { cause: 'release', reason, check_after: checkAfter, resolution: { owner: 'agent', action: SECOND_CHECK_ACTION } };
}

export function waitsOnSecondCheck({ ticket, blocker }: Pick<TicketState, 'ticket' | 'blocker'>): boolean {
  return ticket.status === 'blocked' && blocker?.resolutionAction === SECOND_CHECK_ACTION;
}

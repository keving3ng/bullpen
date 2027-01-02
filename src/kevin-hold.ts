import { hasWorkbenchHoldLabel } from './ask-first-labels.js';
import { WorkbenchError } from './clients/workbench.js';
import type { TicketBlocker, TicketState, WorkbenchClient } from './clients/workbench.js';
import { hasHumanHold } from './trusted-start.js';

export const STOP_ACTION = 'Move the ticket back to Ready to resume it';
export const AGENT_STOP_ACTION = 'Leon moves the ticket back to Ready to resume it';
export const DENIED_ACTION = 'Move the ticket back to Ready to be asked again';
export const KEVIN_ACTION = 'Waits for Kevin to say what happens next';
export const TAP_ACTION = 'Waits for Kevin\'s tap on the triage question';
export const HANDOFF_ACTION = 'Send /handoffs to Bullpen and paste this ticket\'s brief into your laptop agent';
export const STOP_CAUSE = 'user_input';
const KEVIN_OWNERS: readonly string[] = ['user', 'shared'];
const HOLD_ACTIONS: readonly string[] = [STOP_ACTION, DENIED_ACTION, KEVIN_ACTION];
const KEVIN_MARKERS: readonly string[] = [...HOLD_ACTIONS, TAP_ACTION, HANDOFF_ACTION];
const STAYS_STOPPED_SECONDS = 365 * 24 * 60 * 60;
const MS_PER_SECOND = 1000;
const HTTP_FORBIDDEN = 403;
const LOST_REASON = 'Kevin\'s hold';

type MarkedBlocker = Pick<TicketBlocker, 'resolutionOwner' | 'resolutionAction'>;

function carriesKevinsMarker(blocker: MarkedBlocker | undefined): boolean {
  return KEVIN_MARKERS.includes(blocker?.resolutionAction ?? '');
}

export function isKevinsBlocker(blocker: MarkedBlocker | undefined): boolean {
  return KEVIN_OWNERS.includes(blocker?.resolutionOwner ?? '') || carriesKevinsMarker(blocker);
}

export function isHeldByKevin({ ticket, blocker }: Pick<TicketState, 'ticket' | 'blocker'>): boolean {
  return ticket.kevinHeld === true || carriesKevinsMarker(blocker);
}

export function isMarkedHeld({ ticket, blocker }: Pick<TicketState, 'ticket' | 'blocker'>): boolean {
  return isHeldByKevin({ ticket, blocker }) || hasHumanHold(ticket) || hasWorkbenchHoldLabel(ticket.labels);
}

export type BlockerWriter = (blocker: Record<string, unknown>) => Promise<unknown>;

export function staysStoppedBlocker(reason: string, now: Date, action: string = AGENT_STOP_ACTION, cause = 'verification'): Record<string, unknown> {
  const checkAfter = Math.floor(now.getTime() / MS_PER_SECOND) + STAYS_STOPPED_SECONDS;
  return { cause, reason, check_after: checkAfter, resolution: { owner: 'agent', action } };
}

export interface KevinStop {
  kevinHold: WorkbenchClient['kevinHold'];
  write: BlockerWriter;
  ticketId: string;
  reason: string;
  action: string;
}

export async function recordKevinHold(stop: KevinStop): Promise<void> {
  if (await stop.kevinHold?.place(stop.ticketId, stop.reason, stop.action) === true) return;
  try {
    await stop.write({ cause: STOP_CAUSE, reason: stop.reason, resolution: { owner: 'user', action: stop.action } });
  } catch (error) {
    if (!(error instanceof WorkbenchError) || error.status !== HTTP_FORBIDDEN) throw error;
    await stop.write(staysStoppedBlocker(stop.reason, new Date(), stop.action));
  }
}

export async function writeLifted<T>(workbench: Pick<WorkbenchClient, 'kevinHold'>, state: Pick<TicketState, 'ticket' | 'blocker'>, write: (version: number) => Promise<T>): Promise<T> {
  const { id, version } = state.ticket;
  const lifted = await workbench.kevinHold?.lift(id, version) ?? version;
  try {
    return await write(lifted);
  } catch (error) {
    if (state.ticket.kevinHeld === true && lifted !== version) await workbench.kevinHold?.place(id, state.blocker?.reason ?? LOST_REASON, state.blocker?.resolutionAction ?? STOP_ACTION);
    throw error;
  }
}

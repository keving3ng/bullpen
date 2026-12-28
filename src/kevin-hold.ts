import { WorkbenchError } from './clients/workbench.js';
import type { WorkbenchClient, WorkbenchTicket } from './clients/workbench.js';

export const STOP_ACTION = 'Move the ticket back to Ready to resume it';
export const AGENT_STOP_ACTION = 'Leon moves the ticket back to Ready to resume it';
export const STOP_CAUSE = 'user_input';
const STAYS_STOPPED_SECONDS = 365 * 24 * 60 * 60;
const MS_PER_SECOND = 1000;
const HTTP_FORBIDDEN = 403;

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

export async function liftedVersion(workbench: Pick<WorkbenchClient, 'kevinHold'>, ticket: Pick<WorkbenchTicket, 'id' | 'version'>): Promise<number> {
  return await workbench.kevinHold?.lift(ticket.id, ticket.version) ?? ticket.version;
}

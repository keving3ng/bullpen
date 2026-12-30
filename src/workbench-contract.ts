export const WORKBENCH_CONTRACT_HASH = '47bcc04abb2e1f213906ed0ff849956a7574a36fedb8d283c9d6ffb61a2ddb52';

export const TICKET_STATUSES = ['needs_spec', 'ready', 'in_progress', 'waiting_for_results', 'blocked', 'review', 'done', 'cancelled'] as const;
type TicketStatus = (typeof TICKET_STATUSES)[number];
type StatusList = readonly TicketStatus[];

export const FINAL_STATUSES = ['done', 'cancelled'] as const satisfies StatusList;
export const NOT_STARTED_STATUSES: readonly string[] = ['needs_spec', 'ready', 'blocked'] satisfies StatusList;
export const NOT_AWAITING_START_STATUSES: readonly string[] = ['done', 'cancelled', 'in_progress', 'review', 'waiting_for_results'] satisfies StatusList;
export const NOT_STUCK_STATUSES: readonly string[] = ['done', 'cancelled', 'review', 'ready', 'waiting_for_results'] satisfies StatusList;
export const HANDED_IN_STATUSES: readonly string[] = ['review', 'done'] satisfies StatusList;
export const CLAIMLESS_STOP_STATUSES: readonly string[] = ['waiting_for_results', 'ready'] satisfies StatusList;
export const PR_WAIT_STATUSES: readonly string[] = ['blocked', 'review'] satisfies StatusList;
export const WAITING_ON_KEVIN_STATUSES: readonly string[] = ['waiting_for_results', 'review'] satisfies StatusList;
export const LEON_CREATE_STATUSES = ['needs_spec', 'ready'] as const satisfies StatusList;
export const LEON_UPDATE_STATUSES = ['needs_spec', 'cancelled', 'done'] as const satisfies StatusList;
export const RUN_RESULT_STATUSES = ['done', 'blocked'] as const satisfies StatusList;

export function isFinalStatus(status: string): boolean {
  return (FINAL_STATUSES as readonly string[]).includes(status);
}

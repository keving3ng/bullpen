/**
 * Workbench labels that keep a ticket with Kevin (the same set Keg's start gate uses): Leon asks about these, never
 * acts (BULLPEN-127), and Bullpen never answers or retries them on its own (BULLPEN-193).
 */
export const ASK_FIRST_LABELS: readonly string[] = ['security', 'security-core', 'design-choice', 'decision', 'human', 'human-only', 'human-step'];

/**
 * BULLPEN-282: Workbench labels that put a ticket on hold (Kevin's hold in Workbench, as `/hold` is his hold in Bullpen):
 * no start, retry or approval takes it. Compared trimmed and case-insensitively. Also in HUMAN_HELD_LABELS (src/trusted-start.ts).
 */
export const WORKBENCH_HOLD_LABELS: readonly string[] = ['hold', 'on-hold'];

/** True when one of the ticket's labels is a WORKBENCH_HOLD_LABELS label. */
export function hasWorkbenchHoldLabel(labels: readonly string[] | undefined): boolean {
  return (labels ?? []).some((label) => WORKBENCH_HOLD_LABELS.includes(label.trim().toLowerCase()));
}

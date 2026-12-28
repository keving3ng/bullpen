export const ASK_FIRST_LABELS: readonly string[] = ['security', 'security-core', 'design-choice', 'decision', 'human', 'human-only', 'human-step'];

export const QUESTION_PENDING_LABEL = 'question-pending';

export const WORKBENCH_HOLD_LABELS: readonly string[] = ['hold', 'on-hold', QUESTION_PENDING_LABEL];

export function hasWorkbenchHoldLabel(labels: readonly string[] | undefined): boolean {
  return (labels ?? []).some((label) => WORKBENCH_HOLD_LABELS.includes(label.trim().toLowerCase()));
}

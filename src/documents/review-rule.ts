export const DOCUMENT_DECISIONS = ['money', 'security_or_access', 'public_or_launch', 'product_direction', 'standing_approval', 'none'] as const;
export type DocumentDecision = (typeof DOCUMENT_DECISIONS)[number];

export function needsKevinsReview(declared: ReadonlyArray<DocumentDecision | undefined>): boolean {
  return declared.some((decision) => decision !== 'none');
}

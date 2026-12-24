/** The option Tess recommends for a question to Kevin, and the one line saying why. */
export interface Recommendation {
  option: string;
  reason: string;
}

/** The recommendation's option is marked "(recommended)" on its button; it is always the first option. */
export const RECOMMENDED_MARK = ' (recommended)';

export interface OrderedOptions {
  /** The options with the recommended one first. */
  options: string[];
  recommended: Recommendation;
}

/**
 * The options with the recommended one moved first, or undefined when the recommendation is unusable: no option at that
 * index, or a reason that is empty or spans lines. A question to Kevin without one is not sent (decision.ts).
 */
export function orderWithRecommendation(options: readonly string[], index: number | undefined, reason: string | undefined): OrderedOptions | undefined {
  const trimmed = (reason ?? '').trim();
  const chosen = index === undefined ? undefined : options[index];
  if (index === undefined || chosen === undefined || trimmed === '' || trimmed.includes('\n')) return undefined;
  return { options: [chosen, ...options.filter((_, position) => position !== index)], recommended: { option: chosen, reason: trimmed } };
}

/** The line under a question that gives the recommendation's reason. */
export function recommendedLine(recommended: Recommendation): string {
  return `Recommended: ${recommended.reason}`;
}

export function isRecommendation(value: unknown): value is Recommendation {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record['option'] === 'string' && typeof record['reason'] === 'string' && record['reason'] !== '';
}

export const RECOMMENDED_MARK = ' (recommended)';

export interface Recommendation {
  option: string;
  reason: string;
}

export type RecommendedOrder = { ok: true; options: string[] } | { ok: false; reason: string };

const sameOption = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

export function recommendedFirst(options: readonly string[], recommended: Recommendation | undefined): RecommendedOrder {
  if (recommended === undefined) return { ok: true, options: [...options] };
  if (recommended.reason.trim() === '' || recommended.reason.includes('\n')) return { ok: false, reason: 'not sent: the recommendation needs a reason on one line' };
  const index = options.findIndex((option) => sameOption(option, recommended.option));
  const chosen = options[index];
  if (chosen === undefined) return { ok: false, reason: `not sent: the recommended option "${recommended.option.slice(0, 40)}" is not one of the options` };
  return { ok: true, options: [chosen, ...options.filter((_, position) => position !== index)] };
}

export function recommendedLabels(options: readonly string[], recommended: Recommendation | undefined): string[] {
  if (recommended === undefined) return [...options];
  return options.map((option, index) => (index === 0 ? `${option}${RECOMMENDED_MARK}` : option));
}

export function withRecommendationLine(question: string, recommended: Recommendation | undefined): string {
  return recommended === undefined ? question : `${question}\nRecommended: ${recommended.reason.trim()}`;
}

export interface Recommendation {
  option: string;
  reason: string;
}

export const RECOMMENDED_MARK = ' (recommended)';

const LINE_SEPARATOR = /[\r\n\v\f\u0085\u2028\u2029]/;

export interface OrderedOptions {
  options: string[];
  recommended: Recommendation;
}

export function orderWithRecommendation(options: readonly string[], index: number | undefined, reason: string | undefined): OrderedOptions | undefined {
  const trimmed = (reason ?? '').trim();
  const chosen = index === undefined ? undefined : options[index];
  if (index === undefined || chosen === undefined || trimmed === '' || LINE_SEPARATOR.test(trimmed)) return undefined;
  return { options: [chosen, ...options.filter((_, position) => position !== index)], recommended: { option: chosen, reason: trimmed } };
}

export function isRecommendation(value: unknown): value is Recommendation {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record['option'] === 'string' && typeof record['reason'] === 'string' && record['reason'] !== '';
}

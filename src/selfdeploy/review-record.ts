import { z } from 'zod';
import type { ReviewVerdict } from './reviewer.js';
import type { RiskCategory } from './risk.js';

export interface ReleaseReview {
  clean: boolean;
  reason?: string;
}

export const MAX_REASON_CHARS = 600;

export const ReleaseReviewSchema = z.object({ clean: z.boolean(), reason: z.string().max(MAX_REASON_CHARS).optional() });

export function releaseReviewOf(verdict: ReviewVerdict, categories: readonly RiskCategory[]): ReleaseReview {
  const clean = verdict.verdict === 'pass';
  const areas = categories.length === 0 ? undefined : `It changes ${[...new Set(categories)].join(', ')}.`;
  const blocking = verdict.findings.find((finding) => finding.severity === 'critical')?.text;
  const reason = clean ? (verdict.needsKevin ?? areas) : (blocking ?? verdict.needsKevin);
  return reason === undefined ? { clean } : { clean, reason: reason.slice(0, MAX_REASON_CHARS) };
}

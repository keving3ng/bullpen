import { z } from 'zod';
import type { ReviewVerdict } from './reviewer.js';
import type { RiskCategory } from './risk.js';

/** What the release reviewer concluded about one release, as Kevin's approval notice needs it. */
export interface ReleaseReview {
  /** True only when the reviewer read the whole change and did not object. */
  clean: boolean;
  /** Why Kevin is asked (clean), or the reviewer's concern (not clean); absent when none was given. */
  reason?: string;
}

export const MAX_REASON_CHARS = 600;

export const ReleaseReviewSchema = z.object({ clean: z.boolean(), reason: z.string().max(MAX_REASON_CHARS).optional() });

/** Clean: the reviewer's own reason for Kevin's tap, else the high-risk areas. Not clean: its first blocking finding. */
export function releaseReviewOf(verdict: ReviewVerdict, categories: readonly RiskCategory[]): ReleaseReview {
  const clean = verdict.verdict === 'pass';
  const areas = categories.length === 0 ? undefined : `It changes ${[...new Set(categories)].join(', ')}.`;
  const blocking = verdict.findings.find((finding) => finding.severity !== 'minor')?.text;
  const reason = clean ? (verdict.needsKevin ?? areas) : (blocking ?? verdict.needsKevin);
  return reason === undefined ? { clean } : { clean, reason: reason.slice(0, MAX_REASON_CHARS) };
}

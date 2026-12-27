import { z } from 'zod';
import type { ReviewVerdict } from './reviewer.js';
import type { RiskCategory } from './risk.js';

export interface ReleaseReview {
  clean: boolean;
  reason?: string;
}

export const MAX_REASON_CHARS = 600;
export const MAX_RECORDED_REASON_CHARS = 4000;
const PARTIAL_TOKEN = /(?<!\S)\S+$/;

function bounded(reason: string): string {
  if (reason.length <= MAX_RECORDED_REASON_CHARS) return reason;
  return reason.slice(0, MAX_RECORDED_REASON_CHARS).replace(PARTIAL_TOKEN, '');
}

export const ReleaseReviewSchema = z.object({ clean: z.boolean(), reason: z.string().optional() });

export function releaseReviewOf(verdict: ReviewVerdict, categories: readonly RiskCategory[]): ReleaseReview {
  const clean = verdict.verdict === 'pass';
  const areas = categories.length === 0 ? undefined : `It changes ${[...new Set(categories)].join(', ')}.`;
  const blocking = verdict.findings.find((finding) => finding.blocking)?.text;
  const reason = clean ? (verdict.needsKevin ?? areas) : (blocking ?? verdict.needsKevin);
  return reason === undefined ? { clean } : { clean, reason: bounded(reason) };
}

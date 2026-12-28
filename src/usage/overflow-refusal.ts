import type { DatabaseSync } from 'node:sqlite';
import { isCreditExhausted, markCreditExhausted, markSpendLimited, spendLimitedUntil } from './failover-switches.js';
import { spendTermsOf } from './failover.js';
import type { FailoverCaps } from './failover.js';
import type { OverflowProvider } from './overflow.js';

export type OverflowRefusal = 'credit_exhausted' | 'spend_limit';

const CREDIT_TOO_LOW = /credit balance is too low/i;
const SPEND_LIMIT = /reached your specified[\w\s-]*?usage limits|(?:contract|enforced)_spend_limit_reached/i;

export function isCreditTooLowText(text: string): boolean {
  return CREDIT_TOO_LOW.test(text);
}

export function isSpendLimitText(text: string): boolean {
  return SPEND_LIMIT.test(text);
}

export interface RefusalRecord {
  db: DatabaseSync;
  caps: FailoverCaps;
  tz: string;
  now: Date;
  provider: OverflowProvider;
}

export function markOverflowRefusal(record: RefusalRecord, refusal: OverflowRefusal): boolean {
  const { db, caps, tz, now, provider } = record;
  if (refusal === 'spend_limit') {
    if (spendLimitedUntil(db, provider, now) !== undefined) return false;
    markSpendLimited(db, provider, now);
    return true;
  }
  if (isCreditExhausted(db, provider, now, tz, spendTermsOf(caps, provider))) return false;
  markCreditExhausted(db, provider, now);
  return true;
}

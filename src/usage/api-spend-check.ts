import type { DatabaseSync } from 'node:sqlite';
import type { Redactor } from '../store/redact.js';
import { appendEvent } from '../store/events.js';
import { adminSpentUsd } from '../clients/anthropic-admin-usage.js';
import { overflowSpentSince } from './overflow.js';

const ACTOR = 'bullpen';
const PERCENT = 100;
/** The ledger and Anthropic differ by more than this share of Anthropic's figure: logged at `error` level, not `warn`. */
const DRIFT_ERROR_PERCENT = 10;
export const API_SPEND_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface ApiSpendCheckDeps {
  db: DatabaseSync;
  redactor: Redactor;
  /** The `anthropic-admin-key` vault secret, or undefined when Kevin has not stored it. */
  getAdminKey: () => Promise<string | undefined>;
  /** The overflow key's id in the Console (`apikey_...`), not a secret. Undefined: the check is off. */
  apiKeyId: string | undefined;
  fetch: typeof fetch;
  now: () => Date;
}

function utcMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

function utcDayStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * BULLPEN-172: with an Admin API key in the vault and the key id configured, compares the ledger with Anthropic's own
 * count for the key over the completed UTC days of this month and logs both. Returns false when it is not set up.
 * It only reports: the cap keeps using the ledger, which is checked here, never edited from here.
 */
export async function checkApiSpend(deps: ApiSpendCheckDeps): Promise<boolean> {
  if (deps.apiKeyId === undefined) return false;
  const adminKey = await deps.getAdminKey();
  if (adminKey === undefined) return false;
  const now = deps.now();
  const from = utcMonthStart(now);
  const to = utcDayStart(now);
  if (to <= from) return true;
  const adminUsd = await adminSpentUsd({ adminKey, apiKeyId: deps.apiKeyId, startingAt: from, endingAt: to, fetch: deps.fetch });
  const ledgerUsd = overflowSpentSince(deps.db, from, to);
  const driftPercent = adminUsd === 0 ? 0 : ((ledgerUsd - adminUsd) / adminUsd) * PERCENT;
  const kind = Math.abs(driftPercent) > DRIFT_ERROR_PERCENT ? 'error' : 'warn';
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind, payload: { stage: 'api_spend_reconcile', from: from.toISOString(), to: to.toISOString(), ledgerUsd, adminUsd, driftPercent } });
  return true;
}

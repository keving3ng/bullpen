import type { DatabaseSync } from 'node:sqlite';
import type { Redactor } from '../store/redact.js';
import { appendEvent } from '../store/events.js';
import { adminSpentUsd } from '../clients/anthropic-admin-usage.js';
import { overflowSpentSince } from './overflow.js';

const ACTOR = 'bullpen';
const PERCENT = 100;
const DRIFT_ERROR_PERCENT = 10;
export const API_SPEND_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface ApiSpendCheckDeps {
  db: DatabaseSync;
  redactor: Redactor;
  getAdminKey: () => Promise<string | undefined>;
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

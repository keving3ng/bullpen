// BULLPEN-130: the one setting (FACTORY_PHASE) that decides how often the self-audit runs and how far back it looks.
// Early: a daily audit over 24h plus a weekly roll-up. Mature: the original single weekly audit.
export const FACTORY_PHASES = ['early', 'mature'] as const;
export type FactoryPhase = typeof FACTORY_PHASES[number];
export const DEFAULT_FACTORY_PHASE: FactoryPhase = 'early';

/** The seeded job. Early: daily. Mature: weekly (its seeded Saturday schedule). */
export const SELF_AUDIT_JOB = 'self-audit';
/** Early phase only: the weekly roll-up over the daily reports. Its row is removed in the mature phase. */
export const SELF_AUDIT_WEEKLY_JOB = 'self-audit-weekly';

export const WEEKLY_AUDIT_SCHEDULE = 'days sat 01:00';
/** Every day at 03:00 (BULLPEN_TZ), outside the coordinators' busy hours. */
export const DAILY_AUDIT_SCHEDULE = 'daily 03:00';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Estimated cost cap of one weekly audit run; the daily audit gets twice that (Kevin wants depth early on). */
const WEEKLY_AUDIT_BUDGET_USD = 5;
const DAILY_BUDGET_MULTIPLIER = 2;

export type AuditCadence = 'daily' | 'weekly';

export interface AuditScope {
  cadence: AuditCadence;
  windowMs: number;
  budgetUsd: number;
}

export const WEEKLY_AUDIT_SCOPE: AuditScope = { cadence: 'weekly', windowMs: 7 * DAY_MS, budgetUsd: WEEKLY_AUDIT_BUDGET_USD };
export const DAILY_AUDIT_SCOPE: AuditScope = { cadence: 'daily', windowMs: DAY_MS, budgetUsd: WEEKLY_AUDIT_BUDGET_USD * DAILY_BUDGET_MULTIPLIER };

/** The schedule `self-audit` runs on in this phase. */
export function primaryAuditSchedule(phase: FactoryPhase): string {
  return phase === 'early' ? DAILY_AUDIT_SCHEDULE : WEEKLY_AUDIT_SCHEDULE;
}

/** What one fire of `jobName` audits: only the early phase's `self-audit` is daily; every other fire is the weekly look. */
export function auditScopeFor(phase: FactoryPhase, jobName: string): AuditScope {
  return phase === 'early' && jobName === SELF_AUDIT_JOB ? DAILY_AUDIT_SCOPE : WEEKLY_AUDIT_SCOPE;
}

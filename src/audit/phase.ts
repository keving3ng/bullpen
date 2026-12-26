export const FACTORY_PHASES = ['early', 'mature'] as const;
export type FactoryPhase = typeof FACTORY_PHASES[number];
export const DEFAULT_FACTORY_PHASE: FactoryPhase = 'mature';

export const SELF_AUDIT_JOB = 'self-audit';
export const SELF_AUDIT_WEEKLY_JOB = 'self-audit-weekly';

export const WEEKLY_AUDIT_SCHEDULE = 'days sat 01:00';
export const DAILY_AUDIT_SCHEDULE = 'daily 03:00';

const DAY_MS = 24 * 60 * 60 * 1000;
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

export function primaryAuditSchedule(phase: FactoryPhase): string {
  return phase === 'early' ? DAILY_AUDIT_SCHEDULE : WEEKLY_AUDIT_SCHEDULE;
}

export function auditScopeFor(phase: FactoryPhase, jobName: string): AuditScope {
  return phase === 'early' && jobName === SELF_AUDIT_JOB ? DAILY_AUDIT_SCOPE : WEEKLY_AUDIT_SCOPE;
}

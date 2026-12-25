import type { DatabaseSync } from 'node:sqlite';
import type { WeeklyCapabilityReport } from '../triage/capability-ledger.js';
import type { RerouteMode } from './policy.js';
import { firstRecommendationAt, recommendationsSince, transfersSince } from './store.js';
import type { Recommendation, RecommendationOutcome, Transfer } from './store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const GATE_WINDOW_MS = 28 * DAY_MS;
export const GATE_MIN_CHECKED = 10;
export const GATE_MAX_WRONG = 0.1;
export const GATE_MIN_COVERAGE = 0.9;
const FAILED_STATES: readonly Transfer['state'][] = ['returned', 'misrouted', 'failed'];

export interface RerouteReport {
  mismatches: number;
  routed: number;
  confirmed: number;
  falseBlocks: string[];
  misroutes: string[];
  unverified: number;
  transfersOpen: number;
  transfersSucceeded: number;
  transfersFailed: number;
  transfersRolledBack: number;
  avoidedRuns: number;
}

function withOutcome(rows: readonly Recommendation[], outcome: RecommendationOutcome): Recommendation[] {
  return rows.filter((row) => row.outcome === outcome);
}

function ticketsOf(rows: ReadonlyArray<{ ticket: string }>): string[] {
  return [...new Set(rows.map((row) => row.ticket))].sort();
}

function hasRunSince(db: DatabaseSync, ticket: string, since: string): boolean {
  return db.prepare('SELECT 1 AS hit FROM runs WHERE upper(ticket) = ? AND started_at >= ? LIMIT 1').get(ticket, since) !== undefined;
}

export function rerouteReport(db: DatabaseSync, now: Date, windowMs = WEEK_MS): RerouteReport {
  const since = new Date(now.getTime() - windowMs);
  const rows = recommendationsSince(db, since);
  const transfers = transfersSince(db, since);
  const count = (state: Transfer['state']): number => transfers.filter((transfer) => transfer.state === state).length;
  const completed = transfers.filter((transfer) => transfer.state === 'completed');
  return {
    mismatches: ticketsOf(rows).length,
    routed: ticketsOf(rows.filter((row) => row.agent !== undefined)).length,
    confirmed: withOutcome(rows, 'confirmed').length,
    falseBlocks: ticketsOf(withOutcome(rows, 'false_block')),
    misroutes: ticketsOf(withOutcome(rows, 'misroute')),
    unverified: withOutcome(rows, 'unverified').length,
    transfersOpen: transfers.filter((transfer) => transfer.endedAt === undefined).length,
    transfersSucceeded: completed.length,
    transfersFailed: transfers.filter((transfer) => FAILED_STATES.includes(transfer.state)).length,
    transfersRolledBack: count('rolled_back'),
    avoidedRuns: ticketsOf(completed.filter((transfer) => !hasRunSince(db, transfer.ticket, transfer.createdAt))).length,
  };
}

export type RerouteGate = { open: true } | { open: false; reason: string };

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

export function rerouteGate(db: DatabaseSync, baseline: WeeklyCapabilityReport, now: Date): RerouteGate {
  const first = firstRecommendationAt(db);
  if (first === undefined || now.getTime() - Date.parse(first) < WEEK_MS) return { open: false, reason: 'suggestions have been compared with real outcomes for less than a week' };
  const routed = recommendationsSince(db, new Date(now.getTime() - GATE_WINDOW_MS)).filter((row) => row.agent !== undefined);
  const wrong = withOutcome(routed, 'false_block').length + withOutcome(routed, 'misroute').length;
  const checked = wrong + withOutcome(routed, 'confirmed').length;
  if (checked < GATE_MIN_CHECKED) return { open: false, reason: `only ${checked} of the ${GATE_MIN_CHECKED} suggestions needed have a known outcome` };
  if (wrong / checked > GATE_MAX_WRONG) return { open: false, reason: `${percent(wrong / checked)} of suggestions were wrong (at most ${percent(GATE_MAX_WRONG)})` };
  if (baseline.coverage < GATE_MIN_COVERAGE) return { open: false, reason: `the weekly capability check covers ${percent(baseline.coverage)} of open tickets (at least ${percent(GATE_MIN_COVERAGE)})` };
  const flagged = baseline.unavailable + baseline.incorrectBlocks.length;
  const baselineWrong = flagged === 0 ? 0 : baseline.incorrectBlocks.length / flagged;
  if (baselineWrong > GATE_MAX_WRONG) return { open: false, reason: `${percent(baselineWrong)} of the week's flagged tickets finished anyway (at most ${percent(GATE_MAX_WRONG)})` };
  return { open: true };
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function named(tickets: readonly string[]): string {
  return tickets.length === 0 ? '' : ` (${tickets.slice(0, 3).join(', ')}${tickets.length > 3 ? ` and ${tickets.length - 3} more` : ''})`;
}

export function weeklyRerouteLine(report: RerouteReport, mode: RerouteMode, gate: RerouteGate): string | undefined {
  if (mode === 'off' && report.transfersOpen === 0) return undefined;
  if (report.mismatches === 0 && report.transfersOpen + report.transfersSucceeded + report.transfersFailed + report.transfersRolledBack === 0) return undefined;
  const state = mode === 'on' ? (gate.open ? 'on' : `waiting: ${gate.reason}`) : mode === 'shadow' ? 'suggestions only' : 'off';
  return [
    `Hand-offs to other agents (${state}): ${plural(report.mismatches, 'ticket', 'tickets')} a run cannot do, ${report.routed} with an agent that may take ${report.routed === 1 ? 'it' : 'them'}`,
    `checked against what happened: ${report.confirmed} right, ${report.falseBlocks.length} a run could do after all${named(report.falseBlocks)}, ${report.misroutes.length} for the wrong agent${named(report.misroutes)}, ${report.unverified} unknown`,
    `${report.transfersSucceeded} handed off and finished, ${report.transfersFailed} failed, ${report.transfersRolledBack} taken back, ${report.transfersOpen} open; ${plural(report.avoidedRuns, 'wasted run', 'wasted runs')} avoided`,
  ].join('; ') + '.';
}

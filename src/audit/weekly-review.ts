import type { DatabaseSync } from 'node:sqlite';
import type { RunCoverage } from './coverage.js';
import { readFinding } from './findings-lifecycle.js';
import type { AuditWindow, FindingState, LifecyclePlan } from './findings-lifecycle.js';

/**
 * BULLPEN-264: the weekly roll-up's outcome review. Built in code from what the daily and weekly audits already
 * recorded (no extra model call, no second schedule): what changed since the last weekly review, whether earlier
 * verified fixes still hold, which recurring findings cost the most run time, and at most three recommendations, each
 * tied to an existing finding and its linked tasks. It only writes text into the report: no ticket, directive or job
 * is created, so nothing new is authorised.
 */

/** One Boardroom number, when Bullpen has a source for them. */
export interface BoardroomMetric {
  name: string;
  value: number;
  previous?: number;
}

/** ok: the metrics read; missing: no source or none returned; failed: the read threw (logged by the caller). */
export type MetricsRead = { kind: 'ok'; metrics: BoardroomMetric[] } | { kind: 'missing' } | { kind: 'failed' };

export const MAX_RECOMMENDATIONS = 3;
const MAX_RANKED = 5;
const MAX_INTERVENTIONS = 5;
const MAX_CHANGES = 10;
const MAX_METRICS = 5;
const MAX_RECOMMENDATION_CHARS = 300;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** A last weekly review older than this (a week plus a day of retries) means a week was missed. */
const STALE_BASELINE_MS = 8 * DAY_MS;

type ChangeLabel = 'came back after a fix' | 'fixed' | 'new' | 'recurred' | 'state changed' | 'unchanged';

interface FindingWeek {
  id: string;
  title: string;
  state: FindingState;
  label: ChangeLabel;
  /** Distinct events and runs dated since the last weekly review. */
  occurrences: number;
  runs: number;
  minutes: number;
  costUsd: number;
  recurring: boolean;
  tickets: string[];
  recommendation: string | undefined;
  lastDocId: string | undefined;
}

interface Intervention {
  id: string;
  title: string;
  verifiedAt: string;
  outcome: 'holding' | 'came back' | 'fixed this week';
}

export interface WeeklyReview {
  since: string | undefined;
  from: string;
  changes: FindingWeek[];
  ranked: FindingWeek[];
  interventions: Intervention[];
  recommendations: FindingWeek[];
  incomplete: string[];
  metrics: MetricsRead;
}

function text(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

/** The last weekly audit that finished (`ok`) before now; pre-BULLPEN-130 records have no cadence and were weekly. */
function lastWeeklyReview(db: DatabaseSync, before: string): string | undefined {
  const row = db.prepare(
    "SELECT json_extract(payload, '$.at') AS at FROM events WHERE kind = 'audit' AND json_extract(payload, '$.status') = 'ok' "
      + "AND IFNULL(json_extract(payload, '$.cadence'), 'weekly') = 'weekly' AND json_extract(payload, '$.at') < ? ORDER BY id DESC LIMIT 1",
  ).get(before);
  return row === undefined ? undefined : text(row['at']);
}

function idsObservedSince(db: DatabaseSync, from: string): string[] {
  return db.prepare('SELECT DISTINCT finding_id AS id FROM audit_finding_observations WHERE observed_at > ?').all(from).map((row) => String(row['id']));
}

function statesSince(db: DatabaseSync, id: string, from: string): { before: string | undefined; after: string[] } {
  const before = db.prepare('SELECT state FROM audit_finding_observations WHERE finding_id = ? AND observed_at <= ? ORDER BY id DESC LIMIT 1').get(id, from);
  const after = db.prepare('SELECT state FROM audit_finding_observations WHERE finding_id = ? AND observed_at > ? ORDER BY id ASC').all(id, from);
  return { before: before === undefined ? undefined : String(before['state']), after: after.map((row) => String(row['state'])) };
}

function lastDocOf(db: DatabaseSync, id: string): string | undefined {
  const row = db.prepare('SELECT doc_id FROM audit_finding_observations WHERE finding_id = ? ORDER BY id DESC LIMIT 1').get(id);
  return row === undefined ? undefined : text(row['doc_id']);
}

interface Occurrence { kind: string; ref: string }

function occurrencesSince(db: DatabaseSync, plan: LifecyclePlan, id: string, from: string): Occurrence[] {
  const seen = new Map<string, Occurrence>();
  const add = (kind: string, ref: string, at: string | undefined): void => {
    if (at !== undefined && at > from) seen.set(`${kind}:${ref}`, { kind, ref });
  };
  for (const row of db.prepare("SELECT kind, ref, at FROM audit_finding_evidence WHERE finding_id = ? AND role = 'observed'").all(id)) {
    add(String(row['kind']), String(row['ref']), text(row['at']));
  }
  for (const item of plan.observations.find((observation) => observation.id === id)?.evidence ?? []) add(item.kind, item.ref, item.at);
  return [...seen.values()];
}

/** Run time and cost of the runs among the occurrences: the time this finding lost this week. */
function runCost(db: DatabaseSync, occurrences: readonly Occurrence[]): { runs: number; minutes: number; costUsd: number } {
  let runs = 0;
  let minutes = 0;
  let costUsd = 0;
  for (const occurrence of occurrences) {
    if (occurrence.kind !== 'run') continue;
    const row = db.prepare('SELECT started_at, ended_at, cost_usd FROM runs WHERE id = ?').get(occurrence.ref);
    if (row === undefined) continue;
    runs += 1;
    const started = Date.parse(String(row['started_at']));
    const ended = Date.parse(text(row['ended_at']) ?? '');
    if (Number.isFinite(started) && Number.isFinite(ended) && ended > started) minutes += (ended - started) / MINUTE_MS;
    costUsd += Number(row['cost_usd'] ?? 0) || 0;
  }
  return { runs, minutes: Math.round(minutes), costUsd };
}

function labelOf(before: string | undefined, states: readonly string[], isNew: boolean, occurrences: number): ChangeLabel {
  const sequence = [before, ...states];
  const fixedAt = sequence.indexOf('resolved');
  if (fixedAt >= 0 && sequence.slice(fixedAt + 1).includes('reopened')) return 'came back after a fix';
  const final = states.at(-1);
  if (final === 'resolved' && before !== 'resolved') return 'fixed';
  if (isNew) return 'new';
  if (occurrences > 0) return 'recurred';
  return final !== undefined && final !== before ? 'state changed' : 'unchanged';
}

function oneLine(value: string, max: number): string {
  const line = value.replace(/\s+/g, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, max)}…`;
}

function findingWeek(db: DatabaseSync, plan: LifecyclePlan, id: string, from: string): FindingWeek | undefined {
  const record = readFinding(db, id);
  const observation = plan.observations.find((item) => item.id === id);
  const fix = plan.fixes.find((item) => item.id === id && item.accepted);
  const release = plan.releases.find((item) => item.id === id);
  const title = observation?.finding.title ?? record?.title;
  if (title === undefined) return undefined;
  const planStates = [observation?.next, fix === undefined ? undefined : 'resolved', release?.next].filter((state): state is FindingState => state !== undefined);
  const { before, after } = statesSince(db, id, from);
  const states = [...after, ...planStates];
  const state = (states.at(-1) ?? record?.state ?? 'open') as FindingState;
  const isNew = record === undefined || record.firstSeen > from;
  const occurrences = occurrencesSince(db, plan, id, from);
  const cost = runCost(db, occurrences);
  return {
    id, title, state, label: labelOf(before, states, isNew, occurrences.length), occurrences: occurrences.length, ...cost,
    recurring: !isNew || occurrences.length > 1,
    tickets: [...new Set([...(record?.tickets ?? []), ...(observation?.tickets ?? [])])].sort(),
    recommendation: observation === undefined ? undefined : oneLine(observation.finding.recommendation, MAX_RECOMMENDATION_CHARS),
    lastDocId: lastDocOf(db, id),
  };
}

const LABEL_ORDER: readonly ChangeLabel[] = ['came back after a fix', 'new', 'recurred', 'fixed', 'state changed', 'unchanged'];

function byTimeLost(a: FindingWeek, b: FindingWeek): number {
  return b.minutes - a.minutes || b.occurrences - a.occurrences || b.costUsd - a.costUsd
    || LABEL_ORDER.indexOf(a.label) - LABEL_ORDER.indexOf(b.label) || a.id.localeCompare(b.id);
}

function interventions(db: DatabaseSync, plan: LifecyclePlan, weeks: ReadonlyMap<string, FindingWeek>, from: string): Intervention[] {
  const verified = db.prepare("SELECT finding_id AS id, MAX(at) AS at FROM audit_finding_evidence WHERE role = 'verified' GROUP BY finding_id").all()
    .map((row) => ({ id: String(row['id']), at: text(row['at']) ?? '' }));
  for (const fix of plan.fixes.filter((item) => item.accepted)) {
    verified.push({ id: fix.id, at: fix.evidence.map((item) => item.at ?? '').sort().at(-1) ?? '' });
  }
  const latest = new Map<string, string>();
  for (const item of verified) if ((latest.get(item.id) ?? '') <= item.at) latest.set(item.id, item.at);
  return [...latest.entries()]
    .sort((a, b) => b[1].localeCompare(a[1]) || a[0].localeCompare(b[0]))
    .slice(0, MAX_INTERVENTIONS)
    .flatMap(([id, verifiedAt]) => {
      const week = weeks.get(id);
      const record = readFinding(db, id);
      const title = week?.title ?? record?.title;
      if (title === undefined) return [];
      const state = week?.state ?? record?.state;
      const outcome = state !== 'resolved' ? 'came back' : verifiedAt > from || week?.label === 'fixed' ? 'fixed this week' : 'holding';
      return [{ id, title, verifiedAt, outcome }];
    });
}

function failedAuditsIn(db: DatabaseSync, window: AuditWindow): number {
  const row = db.prepare(
    "SELECT COUNT(*) AS n FROM events WHERE kind = 'audit' AND json_extract(payload, '$.status') IN ('failed', 'gave_up') "
      + "AND json_extract(payload, '$.at') >= ? AND json_extract(payload, '$.at') <= ?",
  ).get(window.start, window.end);
  return row === undefined ? 0 : Number(row['n']);
}

function firstRecord(db: DatabaseSync): string | undefined {
  const row = db.prepare('SELECT MIN(ts) AS at FROM events').get();
  return row === undefined ? undefined : text(row['at']);
}

/** Why this week's review may be missing something: each reason is named, so a quiet week is never read as clean. */
function incompleteReasons(db: DatabaseSync, window: AuditWindow, since: string | undefined, coverage: RunCoverage): string[] {
  const reasons: string[] = [];
  if (since === undefined) reasons.push('No earlier weekly review: changes are counted from the start of this window.');
  else if (Date.parse(window.end) - Date.parse(since) > STALE_BASELINE_MS) reasons.push(`The last weekly review was ${since}, more than a week ago: a week was missed.`);
  const first = firstRecord(db);
  if (first !== undefined && first > window.start) reasons.push(`Bullpen's record starts ${first}, after the window start.`);
  const failed = failedAuditsIn(db, window);
  if (failed > 0) reasons.push(`${failed} scheduled ${failed === 1 ? 'audit in the window failed or was' : 'audits in the window failed or were'} skipped.`);
  if (coverage.partial) reasons.push(`This audit read ${coverage.runsRead} of ${coverage.runsInWindow} runs.`);
  return reasons;
}

export interface ReviewInput {
  window: AuditWindow;
  plan: LifecyclePlan;
  coverage: RunCoverage;
  metrics: MetricsRead;
}

export function buildWeeklyReview(db: DatabaseSync, input: ReviewInput): WeeklyReview {
  const { window, plan } = input;
  const since = lastWeeklyReview(db, window.end);
  const from = since ?? window.start;
  const ids = new Set([
    ...idsObservedSince(db, from), ...plan.observations.map((item) => item.id),
    ...plan.fixes.filter((item) => item.accepted).map((item) => item.id), ...plan.releases.map((item) => item.id),
  ]);
  const weeks = new Map<string, FindingWeek>();
  for (const id of ids) {
    const week = findingWeek(db, plan, id, from);
    if (week !== undefined) weeks.set(id, week);
  }
  const all = [...weeks.values()].sort(byTimeLost);
  const changes = all.filter((week) => week.label !== 'unchanged');
  const ranked = all.filter((week) => week.state !== 'resolved' && week.occurrences > 0 && week.recurring);
  return {
    since, from, changes, ranked,
    interventions: interventions(db, plan, weeks, from),
    recommendations: ranked.slice(0, MAX_RECOMMENDATIONS),
    incomplete: incompleteReasons(db, window, since, input.coverage),
    metrics: input.metrics,
  };
}

/** False when nothing happened since the last weekly review: then the weekly roll-up files no report (BULLPEN-264). */
export function reviewHasChanges(review: WeeklyReview): boolean {
  return review.changes.length > 0;
}

function changeLine(week: FindingWeek): string {
  const occurrences = week.occurrences === 0 ? '' : `, ${week.occurrences} new ${week.occurrences === 1 ? 'occurrence' : 'occurrences'}`;
  return `- ${week.id} ${oneLine(week.title, MAX_RECOMMENDATION_CHARS)}: ${week.label} (now ${week.state}${occurrences})`;
}

function impact(week: FindingWeek): string {
  const cost = week.costUsd > 0 ? `, $${week.costUsd.toFixed(2)}` : '';
  return `${week.minutes} run minutes over ${week.runs} ${week.runs === 1 ? 'run' : 'runs'}${cost}, ${week.occurrences} ${week.occurrences === 1 ? 'occurrence' : 'occurrences'}`;
}

function interventionLine(item: Intervention, incomplete: boolean): string {
  const caveat = incomplete ? ' (as far as this incomplete week shows)' : '';
  const outcome = item.outcome === 'holding' ? `holding: no repeat since ${item.verifiedAt}${caveat}`
    : item.outcome === 'came back' ? `came back after the fix verified ${item.verifiedAt}` : `fixed this week, verified ${item.verifiedAt}`;
  return `- ${item.id} ${oneLine(item.title, MAX_RECOMMENDATION_CHARS)}: ${outcome}`;
}

function recommendationLine(week: FindingWeek, index: number): string {
  const advice = week.recommendation ?? `see report ${week.lastDocId ?? 'of its last observation'}`;
  const linked = week.tickets.length === 0 ? 'no linked task; Kevin decides whether to file one' : `linked tasks ${week.tickets.join(', ')}`;
  return `${index + 1}. ${week.id} ${oneLine(week.title, MAX_RECOMMENDATION_CHARS)} (${impact(week)}; ${linked}): ${advice}`;
}

function metricsLines(metrics: MetricsRead): string[] {
  if (metrics.kind === 'missing') return ['Boardroom metrics: not available, so impact is measured from Bullpen\'s own runs only.'];
  if (metrics.kind === 'failed') return ['Boardroom metrics: the read failed this week, so impact is measured from Bullpen\'s own runs only.'];
  if (metrics.metrics.length === 0) return ['Boardroom metrics: none reported this week.'];
  return ['Boardroom metrics:', ...metrics.metrics.slice(0, MAX_METRICS).map((metric) => {
    const previous = metric.previous === undefined ? '' : ` (last week ${metric.previous})`;
    return `- ${oneLine(metric.name, MAX_RECOMMENDATION_CHARS)}: ${metric.value}${previous}`;
  })];
}

function bounded<T>(items: readonly T[], max: number, line: (item: T, index: number) => string): string[] {
  const more = items.length > max ? [`- and ${items.length - max} more`] : [];
  return [...items.slice(0, max).map(line), ...more];
}

/** The `## Week in review` section: bounded lists, and at most three recommendations, none of them acted on. */
export function renderWeeklyReview(review: WeeklyReview): string {
  const since = review.since === undefined ? `the start of this window (${review.from})` : `the last weekly review (${review.since})`;
  const incomplete = review.incomplete.length === 0 ? ['Complete week: every scheduled audit ran and this audit read every run.']
    : ['Incomplete week:', ...review.incomplete.map((reason) => `- ${reason}`)];
  const changes = review.changes.length === 0 ? ['No changes.'] : bounded(review.changes, MAX_CHANGES, changeLine);
  const ranked = review.ranked.length === 0 ? ['No recurring finding cost run time this week.']
    : bounded(review.ranked, MAX_RANKED, (week, index) => `${index + 1}. ${week.id} ${oneLine(week.title, MAX_RECOMMENDATION_CHARS)}: ${impact(week)}`);
  const fixes = review.interventions.length === 0 ? ['No verified fixes yet.']
    : review.interventions.map((item) => interventionLine(item, review.incomplete.length > 0));
  const recommendations = review.recommendations.length === 0 ? ['None this week.'] : review.recommendations.map(recommendationLine);
  return [
    '## Week in review',
    '',
    `Changes since ${since}:`,
    ...changes,
    '',
    ...incomplete,
    '',
    '### Earlier fixes',
    ...fixes,
    '',
    '### Recurring time loss',
    ...ranked,
    ...metricsLines(review.metrics),
    '',
    `### Recommendations (at most ${MAX_RECOMMENDATIONS})`,
    'Suggestions only: nothing was filed, started or approved.',
    ...recommendations,
  ].join('\n');
}

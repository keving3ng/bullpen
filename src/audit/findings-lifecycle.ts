import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AuditCadence } from './phase.js';
import type { Evidence, Finding, VerifiedFix } from './report.js';

export const FINDING_STATES = ['new', 'open', 'waiting', 'handled', 'resolved', 'reopened'] as const;
export type FindingState = typeof FINDING_STATES[number];
export type FindingCounts = Record<FindingState, number>;

const ID_PREFIX = 'AF-';
const ID_HEX_CHARS = 10;
export const FINDING_ID_PATTERN = /^AF-[0-9a-f]{10}$/;
const WAITING_STATUS = /^(blocked|waiting|in_review)/i;

export interface DatedEvidence extends Evidence {
  at: string | undefined;
}

export interface AuditWindow {
  cadence: AuditCadence;
  start: string;
  end: string;
}

export interface FindingRecord {
  id: string;
  category: string;
  title: string;
  state: FindingState;
  firstSeen: string;
  lastSeen: string;
  lastEvidenceAt: string | undefined;
  reports: number;
  recurrences: number;
  reopens: number;
  resolvedAt: string | undefined;
  tickets: string[];
}

export interface FindingObservation {
  id: string;
  finding: Finding;
  previous: FindingRecord | undefined;
  next: FindingState;
  evidence: DatedEvidence[];
  filedBefore: boolean;
  recurrence: boolean;
  regression: boolean;
  tickets: string[];
}

export interface FixDecision {
  id: string;
  accepted: boolean;
  reason: string | undefined;
  evidence: DatedEvidence[];
}

export interface FindingRelease {
  id: string;
  tickets: string[];
  next: FindingState;
}

export interface LifecyclePlan {
  window: AuditWindow;
  observedAt: string;
  observations: FindingObservation[];
  fixes: FixDecision[];
  releases: FindingRelease[];
}

function normalisedTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function idFor(category: string, key: string): string {
  return ID_PREFIX + createHash('sha256').update(`${category}|${key}`).digest('hex').slice(0, ID_HEX_CHARS);
}

export function findingId(db: DatabaseSync, finding: Pick<Finding, 'category' | 'title' | 'finding_id'>): string {
  const named = finding.finding_id;
  if (named !== undefined && FINDING_ID_PATTERN.test(named)) {
    const known = readFinding(db, named);
    if (known !== undefined && known.category === finding.category) return named;
  }
  return idFor(finding.category, normalisedTitle(finding.title));
}

function optionalText(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

function recordOf(row: Record<string, unknown>): FindingRecord {
  return {
    id: String(row['id']),
    category: String(row['category']),
    title: String(row['title']),
    state: String(row['state']) as FindingState,
    firstSeen: String(row['first_seen']),
    lastSeen: String(row['last_seen']),
    lastEvidenceAt: optionalText(row['last_evidence_at']),
    reports: Number(row['reports']),
    recurrences: Number(row['recurrences']),
    reopens: Number(row['reopens']),
    resolvedAt: optionalText(row['resolved_at']),
    tickets: String(row['tickets']).split(',').filter((ticket) => ticket !== ''),
  };
}

export function readFinding(db: DatabaseSync, id: string): FindingRecord | undefined {
  const row = db.prepare('SELECT * FROM audit_findings WHERE id = ?').get(id);
  return row === undefined ? undefined : recordOf(row);
}

export function listFindings(db: DatabaseSync, limit: number): FindingRecord[] {
  return db.prepare('SELECT * FROM audit_findings ORDER BY last_seen DESC, id ASC LIMIT ?').all(limit).map(recordOf);
}

export function waitingFindings(db: DatabaseSync): FindingRecord[] {
  return db.prepare("SELECT * FROM audit_findings WHERE state = 'waiting' ORDER BY id ASC").all().map(recordOf);
}

function evidenceTime(db: DatabaseSync, evidence: Evidence): string | undefined {
  const row = evidence.kind === 'run'
    ? db.prepare('SELECT started_at AS at FROM runs WHERE id = ?').get(evidence.ref)
    : db.prepare('SELECT ts AS at FROM events WHERE id = ?').get(Number(evidence.ref));
  return row === undefined ? undefined : optionalText(row['at']);
}

function datedEvidence(db: DatabaseSync, evidence: readonly Evidence[]): DatedEvidence[] {
  return evidence.map((item) => ({ kind: item.kind, ref: item.ref, at: evidenceTime(db, item) }));
}

export function evidenceTickets(db: DatabaseSync, evidence: readonly Evidence[]): string[] {
  const tickets = new Set<string>();
  for (const item of evidence) {
    const row = item.kind === 'run'
      ? db.prepare('SELECT ticket FROM runs WHERE id = ?').get(item.ref)
      : db.prepare('SELECT ticket FROM events WHERE id = ?').get(Number(item.ref));
    const ticket = row === undefined ? undefined : optionalText(row['ticket']);
    if (ticket !== undefined && ticket !== '') tickets.add(ticket);
  }
  return [...tickets].sort();
}

export function isWaitingStatus(status: string): boolean {
  return WAITING_STATUS.test(status);
}

function latest(times: ReadonlyArray<string | undefined>): string | undefined {
  return times.filter((time): time is string => time !== undefined).sort().at(-1);
}

function seenEvidence(db: DatabaseSync, id: string): Set<string> {
  const rows = db.prepare('SELECT kind, ref FROM audit_finding_evidence WHERE finding_id = ?').all(id);
  return new Set(rows.map((row) => `${String(row['kind'])}:${String(row['ref'])}`));
}

function nextState(previous: FindingRecord | undefined, regression: boolean, waiting: boolean): FindingState {
  if (previous === undefined) return waiting ? 'waiting' : 'new';
  if (previous.state === 'resolved' || previous.state === 'handled') return regression ? 'reopened' : previous.state;
  if (waiting) return 'waiting';
  return previous.reopens > 0 ? 'reopened' : 'open';
}

function verifiedThrough(db: DatabaseSync, id: string): string | undefined {
  const row = db.prepare("SELECT MAX(at) AS at FROM audit_finding_evidence WHERE finding_id = ? AND role = 'verified'").get(id);
  return row === undefined ? undefined : optionalText(row['at']);
}

function ticketsFixedAt(db: DatabaseSync, id: string): string | undefined {
  const row = db.prepare('SELECT CASE WHEN COUNT(*) = COUNT(fixed_at) THEN MAX(fixed_at) END AS at FROM audit_finding_fixes WHERE finding_id = ?').get(id);
  return row === undefined ? undefined : optionalText(row['at']);
}

export function fixedThrough(db: DatabaseSync, record: FindingRecord): string | undefined {
  if (record.state === 'resolved') return verifiedThrough(db, record.id);
  return record.state === 'handled' ? ticketsFixedAt(db, record.id) : undefined;
}

function observe(db: DatabaseSync, id: string, finding: Finding, waitingTickets: ReadonlySet<string>): FindingObservation {
  const record = readFinding(db, id);
  const previous = record === undefined || record.reports === 0 ? undefined : record;
  const evidence = datedEvidence(db, finding.evidence);
  const filedBefore = record !== undefined;
  const seen = filedBefore ? seenEvidence(db, id) : new Set<string>();
  const recurrence = filedBefore && evidence.some((item) => !seen.has(`${item.kind}:${item.ref}`));
  const fixedAt = previous === undefined ? undefined : fixedThrough(db, previous);
  const regression = fixedAt !== undefined && evidence.some((item) => item.at !== undefined && item.at > fixedAt);
  const tickets = evidenceTickets(db, finding.evidence);
  const waiting = tickets.some((ticket) => waitingTickets.has(ticket));
  return { id, finding, previous, next: nextState(previous, regression, waiting), evidence, filedBefore, recurrence, regression, tickets };
}

const PENDING_DOC = 'pending';

export function recordPendingFindings(db: DatabaseSync, plan: LifecyclePlan): void {
  const insert = db.prepare(
    'INSERT OR IGNORE INTO audit_findings (id, category, title, state, first_seen, last_seen, last_evidence_at, reports, recurrences, reopens, tickets) '
      + "VALUES (?, ?, ?, 'new', ?, ?, ?, 0, 0, 0, '')",
  );
  for (const { id, finding, previous, evidence } of plan.observations) {
    if (previous !== undefined) continue;
    storeEvidence(db, id, PENDING_DOC, 'observed', evidence);
    insert.run(id, finding.category, finding.title, plan.observedAt, plan.observedAt, latest(evidence.map((item) => item.at)) ?? null);
  }
}

function decideFix(db: DatabaseSync, fix: VerifiedFix, reported: ReadonlySet<string>, coverageComplete: boolean): FixDecision {
  const evidence = datedEvidence(db, fix.evidence);
  const refuse = (reason: string): FixDecision => ({ id: fix.finding_id, accepted: false, reason, evidence });
  const known = readFinding(db, fix.finding_id);
  if (known === undefined || known.reports === 0) return refuse('no finding has this id');
  if (known.state === 'resolved') return refuse('already resolved');
  if (reported.has(fix.finding_id)) return refuse('this report also observes the finding');
  if (!coverageComplete) return refuse('this audit did not read every run in its window');
  if (evidence.some((item) => item.at === undefined)) return refuse('some verification evidence does not exist');
  const after = known.lastEvidenceAt;
  if (after === undefined || !evidence.some((item) => item.at !== undefined && item.at > after)) {
    return refuse('no verification evidence is dated after the finding\'s last evidence');
  }
  return { id: fix.finding_id, accepted: true, reason: undefined, evidence };
}

export interface PlanInput {
  window: AuditWindow;
  observedAt: Date;
  findings: readonly Finding[];
  fixes: readonly VerifiedFix[];
  waitingTickets: ReadonlySet<string>;
  unblockedTickets: ReadonlySet<string>;
  coverageComplete: boolean;
}

export function planLifecycle(db: DatabaseSync, input: PlanInput): LifecyclePlan {
  const observations: FindingObservation[] = [];
  const ids = new Set<string>();
  for (const finding of input.findings) {
    const id = findingId(db, finding);
    if (ids.has(id)) continue;
    ids.add(id);
    observations.push(observe(db, id, finding, input.waitingTickets));
  }
  const fixes: FixDecision[] = [];
  const fixed = new Set<string>();
  for (const fix of input.fixes) {
    if (fixed.has(fix.finding_id)) continue;
    fixed.add(fix.finding_id);
    fixes.push(decideFix(db, fix, ids, input.coverageComplete));
  }
  const settled = new Set([...ids, ...fixes.filter((fix) => fix.accepted).map((fix) => fix.id)]);
  const releases = planReleases(db, settled, input.unblockedTickets);
  return { window: input.window, observedAt: input.observedAt.toISOString(), observations, fixes, releases };
}

function planReleases(db: DatabaseSync, settled: ReadonlySet<string>, unblockedTickets: ReadonlySet<string>): FindingRelease[] {
  return waitingFindings(db)
    .filter((record) => !settled.has(record.id) && record.tickets.length > 0 && record.tickets.every((ticket) => unblockedTickets.has(ticket)))
    .map((record) => ({ id: record.id, tickets: record.tickets, next: record.reopens > 0 ? 'reopened' : 'open' }));
}

function storeEvidence(db: DatabaseSync, findingId: string, docId: string, role: 'observed' | 'verified', evidence: readonly DatedEvidence[]): void {
  const insert = db.prepare(
    'INSERT OR IGNORE INTO audit_finding_evidence (finding_id, doc_id, role, kind, ref, at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const item of evidence) insert.run(findingId, docId, role, item.kind, item.ref, item.at ?? null);
}

function applyObservation(db: DatabaseSync, plan: LifecyclePlan, docId: string, observation: FindingObservation): void {
  const { id, finding, previous } = observation;
  const lastEvidenceAt = latest([previous?.lastEvidenceAt, ...observation.evidence.map((item) => item.at)]);
  const tickets = [...new Set([...(previous?.tickets ?? []), ...observation.tickets])].sort().join(',');
  if (previous === undefined) {
    db.prepare(
      'INSERT INTO audit_findings (id, category, title, state, first_seen, last_seen, last_evidence_at, reports, recurrences, reopens, tickets) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 0, ?) '
        + 'ON CONFLICT (id) DO UPDATE SET title = excluded.title, state = excluded.state, last_seen = excluded.last_seen, '
        + 'last_evidence_at = excluded.last_evidence_at, reports = 1, tickets = excluded.tickets',
    ).run(id, finding.category, finding.title, observation.next, plan.observedAt, plan.observedAt, lastEvidenceAt ?? null, tickets);
  } else {
    db.prepare(
      'UPDATE audit_findings SET state = ?, title = ?, last_seen = ?, last_evidence_at = ?, reports = reports + 1, '
        + 'recurrences = recurrences + ?, reopens = reopens + ?, resolved_at = ?, tickets = ? WHERE id = ?',
    ).run(
      observation.next, finding.title, plan.observedAt, lastEvidenceAt ?? null, observation.recurrence ? 1 : 0, observation.regression ? 1 : 0,
      observation.next === 'resolved' ? previous.resolvedAt ?? null : null, tickets, id,
    );
  }
  db.prepare(
    'INSERT INTO audit_finding_observations (finding_id, doc_id, cadence, window_start, window_end, observed_at, state) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, docId, plan.window.cadence, plan.window.start, plan.window.end, plan.observedAt, observation.next);
  db.prepare('DELETE FROM audit_finding_evidence WHERE finding_id = ? AND doc_id = ?').run(id, PENDING_DOC);
  storeEvidence(db, id, docId, 'observed', observation.evidence);
}

function applyFix(db: DatabaseSync, plan: LifecyclePlan, docId: string, fix: FixDecision): void {
  if (!fix.accepted) return;
  db.prepare("UPDATE audit_findings SET state = 'resolved', resolved_at = ? WHERE id = ?").run(plan.observedAt, fix.id);
  db.prepare(
    "INSERT INTO audit_finding_observations (finding_id, doc_id, cadence, window_start, window_end, observed_at, state) VALUES (?, ?, ?, ?, ?, ?, 'resolved')",
  ).run(fix.id, docId, plan.window.cadence, plan.window.start, plan.window.end, plan.observedAt);
  storeEvidence(db, fix.id, docId, 'verified', fix.evidence);
}

function applyRelease(db: DatabaseSync, plan: LifecyclePlan, docId: string, release: FindingRelease): void {
  db.prepare('UPDATE audit_findings SET state = ? WHERE id = ?').run(release.next, release.id);
  db.prepare(
    'INSERT INTO audit_finding_observations (finding_id, doc_id, cadence, window_start, window_end, observed_at, state) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(release.id, docId, plan.window.cadence, plan.window.start, plan.window.end, plan.observedAt, release.next);
}

export function applyLifecycle(db: DatabaseSync, plan: LifecyclePlan, docId: string): void {
  for (const observation of plan.observations) applyObservation(db, plan, docId, observation);
  for (const fix of plan.fixes) applyFix(db, plan, docId, fix);
  for (const release of plan.releases) applyRelease(db, plan, docId, release);
}

export function findingCounts(db: DatabaseSync): FindingCounts {
  const counts: FindingCounts = { new: 0, open: 0, waiting: 0, handled: 0, resolved: 0, reopened: 0 };
  for (const row of db.prepare('SELECT state, COUNT(*) AS n FROM audit_findings WHERE reports > 0 GROUP BY state').all()) {
    const state = String(row['state']);
    if ((FINDING_STATES as readonly string[]).includes(state)) counts[state as FindingState] = Number(row['n']);
  }
  return counts;
}

export interface FindingDetails {
  places: string[];
  suspectedCause: string;
}

export function recordFindingDetails(db: DatabaseSync, id: string, details: FindingDetails): void {
  const places = [...new Set([...(readFindingDetails(db, id)?.places ?? []), ...details.places])];
  db.prepare(
    'INSERT INTO audit_finding_details (finding_id, places, suspected_cause) VALUES (?, ?, ?) '
      + 'ON CONFLICT (finding_id) DO UPDATE SET places = excluded.places, suspected_cause = excluded.suspected_cause',
  ).run(id, JSON.stringify(places), details.suspectedCause);
}

function readFindingDetails(db: DatabaseSync, id: string): FindingDetails | undefined {
  const row = db.prepare('SELECT places, suspected_cause FROM audit_finding_details WHERE finding_id = ?').get(id);
  if (row === undefined) return undefined;
  return { places: JSON.parse(String(row['places'])) as string[], suspectedCause: String(row['suspected_cause']) };
}

export interface FindingEvidenceLink {
  docId: string;
  role: 'observed' | 'verified';
  kind: string;
  ref: string;
  at: string | undefined;
}

export interface FindingHistoryEntry {
  docId: string;
  cadence: string;
  windowStart: string;
  windowEnd: string;
  observedAt: string;
  state: string;
  number: number;
}

export function findingHistory(db: DatabaseSync, id: string): { reports: FindingHistoryEntry[]; evidence: FindingEvidenceLink[] } {
  const reports = db
    .prepare(
      'SELECT doc_id, cadence, window_start, window_end, observed_at, state, '
        + '(SELECT COUNT(*) FROM audit_finding_observations AS earlier WHERE earlier.doc_id = o.doc_id AND earlier.id <= o.id) AS number '
        + 'FROM audit_finding_observations AS o WHERE finding_id = ? ORDER BY id ASC',
    )
    .all(id)
    .map((row) => ({
      docId: String(row['doc_id']),
      cadence: String(row['cadence']),
      windowStart: String(row['window_start']),
      windowEnd: String(row['window_end']),
      observedAt: String(row['observed_at']),
      state: String(row['state']),
      number: Number(row['number']),
    }));
  const evidence = db
    .prepare('SELECT doc_id, role, kind, ref, at FROM audit_finding_evidence WHERE finding_id = ? ORDER BY id ASC')
    .all(id)
    .map((row) => ({
      docId: String(row['doc_id']),
      role: String(row['role']) === 'verified' ? 'verified' as const : 'observed' as const,
      kind: String(row['kind']),
      ref: String(row['ref']),
      at: optionalText(row['at']),
    }));
  return { reports, evidence };
}

export function projectedCounts(db: DatabaseSync, plan: LifecyclePlan): FindingCounts {
  const counts = findingCounts(db);
  const move = (from: FindingState | undefined, to: FindingState): void => {
    if (from !== undefined) counts[from] -= 1;
    counts[to] += 1;
  };
  for (const observation of plan.observations) move(observation.previous?.state, observation.next);
  for (const fix of plan.fixes) {
    if (fix.accepted) move(readFinding(db, fix.id)?.state, 'resolved');
  }
  for (const release of plan.releases) move('waiting', release.next);
  return counts;
}

const VIEW_LIMIT = 100;

export function auditFindingsView(db: DatabaseSync, withTitles: boolean): Record<string, unknown> {
  const findings = listFindings(db, VIEW_LIMIT).filter((finding) => finding.reports > 0).map((finding) => {
    const history = findingHistory(db, finding.id);
    const view: Record<string, unknown> = {
      id: finding.id,
      category: finding.category,
      state: finding.state,
      firstSeen: finding.firstSeen,
      lastSeen: finding.lastSeen,
      lastEvidenceAt: finding.lastEvidenceAt ?? null,
      resolvedAt: finding.resolvedAt ?? null,
      reports: finding.reports,
      recurrences: finding.recurrences,
      reopens: finding.reopens,
      tasks: finding.tickets,
      history: history.reports,
      evidence: history.evidence,
    };
    if (withTitles) Object.assign(view, { title: finding.title }, readFindingDetails(db, finding.id));
    return view;
  });
  return { counts: findingCounts(db), findings };
}

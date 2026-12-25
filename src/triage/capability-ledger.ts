import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import type { Redactor } from '../store/redact.js';
import { listRecentRuns } from '../store/runs.js';
import type { RecentRun } from '../store/runs.js';
import { PREFLIGHT_RULES_VERSION, preflightTicket } from './preflight.js';
import type { CapabilityGap, CapabilityVerdict, PreflightResult } from './preflight.js';

export const CAPABILITY_STALE_MS = 2 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const FINGERPRINT_HEX = 16;
const SAMPLE_SIZE = 3;
const WEEKLY_RUNS_LIMIT = 500;
const BLOCKED_OUTCOME = 'blocked';
const DONE_OUTCOME = 'done';

export const CAPABILITY_EXCLUDES = ['dependencies', 'human_approvals', 'release_gates', 'temporary_capacity'] as const;

const CAPABILITY_BLOCK = /capability_mismatch|not a bullpen project|kevin'?s (?:mac|laptop)|home folder|only on the mac|bigger model|max(?:imum)? effort|(?:has|have) no deploy|no deploy (?:configured|step)|(?:cannot|can't|could not) (?:read|reach|open) (?:bullpen'?s (?:own )?database|the (?:\w+ )?repo)|another repo(?:sitory)?|not a (?:managed|configured) (?:project|repo)/i;

export function isCapabilityBlock(reason: string): boolean {
  return CAPABILITY_BLOCK.test(reason);
}

export type CapabilityFreshness = 'fresh' | 'stale';

export interface CapabilityRow {
  ticket: string;
  workbenchProject: string;
  project?: string;
  revision: number;
  checkedAt: string;
  freshness: CapabilityFreshness;
  verdict: CapabilityVerdict;
  reason?: string;
  remedy?: string;
  owner?: string;
  gaps: Array<Omit<CapabilityGap, 'evidence'> & { evidence?: string }>;
}

export interface CapabilityConfig {
  projects: readonly ProjectConfig[];
  isProtected(project: ProjectConfig): boolean;
}

export interface SweepSummary {
  assessed: number;
  changed: number;
  closed: number;
}

export function capabilityFingerprint(config: CapabilityConfig): string {
  const shape = config.projects
    .map((project) => ({ name: project.name, kind: project.kind, workbench: project.workbenchProject, repo: project.repo, deploy: project.deploy.kind, protected: config.isProtected(project) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return createHash('sha256').update(JSON.stringify({ rules: PREFLIGHT_RULES_VERSION, shape })).digest('hex').slice(0, FINGERPRINT_HEX);
}

export function assessTicket(
  ticket: Pick<WorkbenchTicket, 'id' | 'title' | 'description' | 'acceptance' | 'version'>, workbenchProject: string, config: CapabilityConfig,
): { project?: string; result: PreflightResult } {
  const project = config.projects.find((candidate) => candidate.workbenchProject.toLowerCase() === workbenchProject.toLowerCase());
  if (project === undefined) {
    const gap: CapabilityGap = { reason: 'no_bullpen_project', evidence: workbenchProject, route: 'handoff', owner: 'kevin', remedy: `no Bullpen project runs Workbench project ${workbenchProject}: add one to Bullpen's config, or hand the ticket to Kevin's foreground agent` };
    return { result: { verdict: 'unavailable', version: ticket.version, gaps: [gap] } };
  }
  return { project: project.name, result: preflightTicket(ticket, project, config.projects, config.isProtected(project)) };
}

export interface VerdictInput {
  ticket: string;
  workbenchProject: string;
  project?: string;
  fingerprint: string;
  result: PreflightResult;
  now: Date;
}

export function recordVerdict(db: DatabaseSync, redactor: Redactor, input: VerdictInput): 'recorded' | 'repeated' | 'older' {
  const id = input.ticket.toUpperCase();
  const at = input.now.toISOString();
  const gaps = JSON.stringify(input.result.gaps.map((gap) => ({ ...gap, evidence: redactor.redact(gap.evidence) })));
  const row = db.prepare('SELECT version, fingerprint, verdict, gaps FROM capability_verdicts WHERE ticket = ?').get(id);
  if (row !== undefined && Number(row['version']) > input.result.version) {
    db.prepare('UPDATE capability_verdicts SET closed_at = NULL WHERE ticket = ?').run(id);
    return 'older';
  }
  if (row !== undefined && Number(row['version']) === input.result.version && row['fingerprint'] === input.fingerprint && row['verdict'] === input.result.verdict && row['gaps'] === gaps) {
    db.prepare('UPDATE capability_verdicts SET checked_at = ?, closed_at = NULL WHERE ticket = ?').run(at, id);
    return 'repeated';
  }
  db.prepare(`INSERT INTO capability_verdicts (ticket, workbench_project, project, version, fingerprint, verdict, gaps, checked_at, changed_at, closed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    ON CONFLICT(ticket) DO UPDATE SET workbench_project = excluded.workbench_project, project = excluded.project, version = excluded.version,
      fingerprint = excluded.fingerprint, verdict = excluded.verdict, gaps = excluded.gaps, checked_at = excluded.checked_at,
      changed_at = excluded.changed_at, closed_at = NULL`)
    .run(id, input.workbenchProject, input.project ?? null, input.result.version, input.fingerprint, input.result.verdict, gaps, at, at);
  return 'recorded';
}

export interface ListedProject {
  projectId: string;
  open: ReadonlyArray<Pick<WorkbenchTicket, 'id' | 'title' | 'description' | 'acceptance' | 'version'>>;
}

function sweepProject(db: DatabaseSync, redactor: Redactor, listing: ListedProject, config: CapabilityConfig, fingerprint: string, now: Date): SweepSummary {
  const open = new Set(listing.open.map((ticket) => ticket.id.toUpperCase()));
  let changed = 0;
  for (const ticket of listing.open) {
    const { project, result } = assessTicket(ticket, listing.projectId, config);
    if (recordVerdict(db, redactor, { ticket: ticket.id, workbenchProject: listing.projectId, project, fingerprint, result, now }) === 'recorded') changed += 1;
  }
  const gone = db.prepare('SELECT ticket FROM capability_verdicts WHERE workbench_project = ? AND closed_at IS NULL').all(listing.projectId)
    .map((row) => String(row['ticket'])).filter((id) => !open.has(id));
  for (const id of gone) db.prepare('UPDATE capability_verdicts SET closed_at = ? WHERE ticket = ?').run(now.toISOString(), id);
  return { assessed: listing.open.length, changed, closed: gone.length };
}

export function sweepCapabilities(db: DatabaseSync, redactor: Redactor, listed: readonly ListedProject[], config: CapabilityConfig, now: Date): SweepSummary {
  const fingerprint = capabilityFingerprint(config);
  const summary: SweepSummary = { assessed: 0, changed: 0, closed: 0 };
  for (const listing of listed) {
    const swept = sweepProject(db, redactor, listing, config, fingerprint, now);
    summary.assessed += swept.assessed;
    summary.changed += swept.changed;
    summary.closed += swept.closed;
  }
  return summary;
}

function parseGaps(raw: unknown): CapabilityGap[] {
  try {
    const parsed: unknown = JSON.parse(String(raw));
    return Array.isArray(parsed) ? (parsed as CapabilityGap[]) : [];
  } catch {
    return [];
  }
}

function toRow(row: Record<string, unknown>, fingerprint: string, now: Date, withEvidence: boolean): CapabilityRow {
  const checkedAt = String(row['checked_at']);
  const fresh = row['fingerprint'] === fingerprint && now.getTime() - Date.parse(checkedAt) <= CAPABILITY_STALE_MS;
  const gaps = parseGaps(row['gaps']).map((gap) => (withEvidence ? gap : { reason: gap.reason, route: gap.route, remedy: gap.remedy, owner: gap.owner }));
  const base = {
    ticket: String(row['ticket']),
    workbenchProject: String(row['workbench_project']),
    ...(row['project'] === null ? {} : { project: String(row['project']) }),
    revision: Number(row['version']),
    checkedAt,
  };
  if (!fresh) {
    return { ...base, freshness: 'stale', verdict: 'unknown', reason: 'stale_evidence', remedy: 'the last check is older than two hours or Bullpen\'s config changed since: it is redone with the next triage pass', owner: 'leon', gaps };
  }
  const first = gaps[0];
  const verdict = String(row['verdict']) as CapabilityVerdict;
  return { ...base, freshness: 'fresh', verdict, ...(first === undefined ? {} : { reason: first.reason, remedy: first.remedy, owner: first.owner }), gaps };
}

export interface CapabilityQuery {
  fingerprint: string;
  now: Date;
  workbenchProject?: string;
  withEvidence: boolean;
}

export function listCapabilities(db: DatabaseSync, query: CapabilityQuery): CapabilityRow[] {
  const rows = query.workbenchProject === undefined
    ? db.prepare('SELECT * FROM capability_verdicts WHERE closed_at IS NULL ORDER BY ticket').all()
    : db.prepare('SELECT * FROM capability_verdicts WHERE closed_at IS NULL AND workbench_project = ? ORDER BY ticket').all(query.workbenchProject);
  return rows.map((row) => toRow(row, query.fingerprint, query.now, query.withEvidence));
}

export function capabilityOf(db: DatabaseSync, ticket: string, query: CapabilityQuery): CapabilityRow | { ticket: string; verdict: 'unknown'; reason: 'not_assessed' } {
  const row = db.prepare('SELECT * FROM capability_verdicts WHERE ticket = ? AND closed_at IS NULL').get(ticket.toUpperCase());
  return row === undefined ? { ticket: ticket.toUpperCase(), verdict: 'unknown', reason: 'not_assessed' } : toRow(row, query.fingerprint, query.now, query.withEvidence);
}

export interface WeeklyCapabilityReport {
  open: number;
  supported: number;
  unavailable: number;
  unknown: number;
  coverage: number;
  blockedOnCapability: number;
  missed: string[];
  incorrectBlocks: string[];
}

export function weeklyCapabilityReport(db: DatabaseSync, fingerprint: string, now: Date): WeeklyCapabilityReport {
  const rows = listCapabilities(db, { fingerprint, now, withEvidence: false });
  const count = (verdict: CapabilityVerdict): number => rows.filter((row) => row.verdict === verdict).length;
  const fresh = rows.filter((row) => row.freshness === 'fresh').length;
  const stored = new Map<string, { verdict: string; since: number }>();
  for (const row of db.prepare('SELECT ticket, verdict, changed_at FROM capability_verdicts').all()) {
    stored.set(String(row['ticket']), { verdict: String(row['verdict']), since: Date.parse(String(row['changed_at'])) });
  }
  const verdictAtStart = (run: RecentRun): string | undefined => {
    const entry = stored.get(run.ticket.toUpperCase());
    return entry !== undefined && entry.since <= Date.parse(run.startedAt) ? entry.verdict : undefined;
  };
  const since = now.getTime() - WEEK_MS;
  const week = listRecentRuns(db, { limit: WEEKLY_RUNS_LIMIT }).filter((run) => Date.parse(run.endedAt) >= since);
  const capabilityBlocks = week.filter((run) => run.outcome === BLOCKED_OUTCOME && isCapabilityBlock(run.reason ?? ''));
  const missed = [...new Set(capabilityBlocks.filter((run) => verdictAtStart(run) === 'supported').map((run) => run.ticket.toUpperCase()))];
  const incorrectBlocks = [...new Set(week.filter((run) => run.outcome === DONE_OUTCOME && verdictAtStart(run) === 'unavailable').map((run) => run.ticket.toUpperCase()))];
  return {
    open: rows.length,
    supported: count('supported'),
    unavailable: count('unavailable'),
    unknown: count('unknown'),
    coverage: rows.length === 0 ? 1 : fresh / rows.length,
    blockedOnCapability: capabilityBlocks.length,
    missed,
    incorrectBlocks,
  };
}

function sample(tickets: readonly string[]): string {
  const named = tickets.slice(0, SAMPLE_SIZE).join(', ');
  return tickets.length > SAMPLE_SIZE ? `${named} and ${tickets.length - SAMPLE_SIZE} more` : named;
}

export function weeklyCapabilityLine(report: WeeklyCapabilityReport): string | undefined {
  if (report.open === 0 && report.blockedOnCapability === 0) return undefined;
  const parts = [
    `Capability check: ${report.open} open ${report.open === 1 ? 'ticket' : 'tickets'} (${report.supported} a run can do, ${report.unavailable} it cannot, ${report.unknown} unknown; ${Math.round(report.coverage * 100)}% checked in the last two hours)`,
    `${report.blockedOnCapability} ${report.blockedOnCapability === 1 ? 'run' : 'runs'} blocked this week on something a run cannot do${report.missed.length === 0 ? '' : ` (${report.missed.length} the check missed: ${sample(report.missed)})`}`,
    report.incorrectBlocks.length === 0 ? undefined : `${report.incorrectBlocks.length} flagged ${report.incorrectBlocks.length === 1 ? 'ticket' : 'tickets'} finished anyway (${sample(report.incorrectBlocks)})`,
  ];
  return `${parts.filter((part) => part !== undefined).join('; ')}.`;
}

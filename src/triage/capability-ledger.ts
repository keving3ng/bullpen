import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import type { Redactor } from '../store/redact.js';
import { listRecentRuns } from '../store/runs.js';
import type { RecentRun } from '../store/runs.js';
import { PREFLIGHT_RULES_VERSION, preflightTicket } from './preflight.js';
import type { CapabilityGap, CapabilityVerdict, PreflightResult } from './preflight.js';

/**
 * BULLPEN-203 (decision 3B): the capability preflight's latest verdict for every open ticket, in every Workbench
 * project, kept so a reader (Workbench's milestone list and detail, the weekly review) can see whether a run could do
 * a ticket without starting one. Each verdict is stored with the ticket version and the capability fingerprint
 * (Bullpen's project config as the rules read it, plus the rules' version) it was computed from.
 *
 * The sweep (sweepCapabilities, run with every triage pass over the same listing) recomputes each open ticket from
 * scratch, so a missed or repeated event changes nothing: the next sweep reconciles it. Recording is idempotent for a
 * repeated (version, fingerprint), ignores a version older than the stored one (an out-of-order update), closes a
 * ticket that left a listed project (done, cancelled, revoked) and reopens it when it comes back (restored). A change
 * to infrastructure, repo mapping, project rules or the protected list changes the fingerprint, so every stored
 * verdict reads stale until the next sweep recomputes it.
 *
 * Read-only: nothing here starts a run, changes a permission or requests an approval. The verdict is about capability
 * only; dependencies, human approvals, release gates and temporary capacity (pacer, holds) are checked elsewhere.
 * Missing or stale evidence reads as unknown. Dispatch recomputes the verdict from the live ticket before each start
 * with the same rules (src/scheduler/auto-dispatch.ts, src/leon/tools-runs.ts).
 */

/** A stored verdict older than this (two missed 30-minute triage passes and then some) reads as stale, so unknown. */
export const CAPABILITY_STALE_MS = 2 * 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const FINGERPRINT_HEX = 16;
/** Ticket ids named in a weekly line's sample. */
const SAMPLE_SIZE = 3;
/** Ended runs read for the weekly comparison. */
const WEEKLY_RUNS_LIMIT = 500;
const BLOCKED_OUTCOME = 'blocked';
const DONE_OUTCOME = 'done';

/** What the verdict leaves out, so a reader never mistakes "supported" for "ready to start". */
export const CAPABILITY_EXCLUDES = ['dependencies', 'human_approvals', 'release_gates', 'temporary_capacity'] as const;

/**
 * A blocked run's reason that names a capability the run lacked (the audit's mismatches), as opposed to a failing
 * test, a dependency or capacity. A heuristic over free text, only for the weekly predicted-versus-actual count. The
 * docs-run block on non-documentation paths is left out: an unrelated concurrent change to main gives it too.
 */
const CAPABILITY_BLOCK = /capability_mismatch|not a bullpen project|kevin'?s (?:mac|laptop)|home folder|only on the mac|bigger model|max(?:imum)? effort|(?:has|have) no deploy|no deploy (?:configured|step)|(?:cannot|can't|could not) (?:read|reach|open) (?:bullpen'?s (?:own )?database|the (?:\w+ )?repo)|another repo(?:sitory)?|not a (?:managed|configured) (?:project|repo)/i;

export type CapabilityFreshness = 'fresh' | 'stale';

/** One ticket's capability result as readers see it. */
export interface CapabilityRow {
  ticket: string;
  workbenchProject: string;
  /** The Bullpen project that would run it; undefined when no Bullpen project carries the Workbench project. */
  project?: string;
  /** The ticket version the stored verdict was computed from: a later revision means the verdict is stale. */
  revision: number;
  checkedAt: string;
  freshness: CapabilityFreshness;
  /** The stored verdict when fresh; unknown when stale. */
  verdict: CapabilityVerdict;
  /** The first gap's stable reason, remedy and owner (stale_evidence when stale); undefined when supported. */
  reason?: string;
  remedy?: string;
  owner?: string;
  gaps: Array<Omit<CapabilityGap, 'evidence'> & { evidence?: string }>;
}

/**
 * Bullpen's projects and its protected-project rule (isProtectedProject, passed in so this module stays free of the
 * dispatch-authority import).
 */
export interface CapabilityConfig {
  projects: readonly ProjectConfig[];
  isProtected(project: ProjectConfig): boolean;
}

export interface SweepSummary {
  assessed: number;
  changed: number;
  closed: number;
}

/** The capability fingerprint: what the rules read of Bullpen's config, plus the rules' version. */
export function capabilityFingerprint(config: CapabilityConfig): string {
  const shape = config.projects
    .map((project) => ({ name: project.name, kind: project.kind, workbench: project.workbenchProject, repo: project.repo, deploy: project.deploy.kind, protected: config.isProtected(project) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return createHash('sha256').update(JSON.stringify({ rules: PREFLIGHT_RULES_VERSION, shape })).digest('hex').slice(0, FINGERPRINT_HEX);
}

/** The verdict for a ticket in `workbenchProject`: the preflight for its Bullpen project, or unavailable when there is none. */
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

/**
 * Stores one verdict. `older`: the stored verdict is for a later ticket version (an out-of-order update), so nothing
 * changed. `repeated`: same version, fingerprint and result; only the check time moves. Either way a closed ticket
 * that is listed again is reopened (restored).
 */
export function recordVerdict(db: DatabaseSync, redactor: Redactor, input: VerdictInput): 'recorded' | 'repeated' | 'older' {
  const id = input.ticket.toUpperCase();
  const at = input.now.toISOString();
  // Evidence is ticket text: redacted before it is stored.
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

/** One Workbench project's open tickets as a listing gave them. */
export interface ListedProject {
  projectId: string;
  open: ReadonlyArray<Pick<WorkbenchTicket, 'id' | 'title' | 'description' | 'acceptance' | 'version'>>;
}

/** One listed project: each open ticket recomputed, then the stored ones it no longer lists closed. */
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

/**
 * Recomputes every listed open ticket and closes the stored verdicts of tickets no longer open in a listed project.
 * A project whose listing failed is not in `listed`: its verdicts stay as they are and turn stale.
 */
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
  /** Only this Workbench project's tickets. */
  workbenchProject?: string;
  /** Ticket text is shown only to a viewer who may see it. */
  withEvidence: boolean;
}

/** Every open ticket's capability result, by ticket id. */
export function listCapabilities(db: DatabaseSync, query: CapabilityQuery): CapabilityRow[] {
  const rows = query.workbenchProject === undefined
    ? db.prepare('SELECT * FROM capability_verdicts WHERE closed_at IS NULL ORDER BY ticket').all()
    : db.prepare('SELECT * FROM capability_verdicts WHERE closed_at IS NULL AND workbench_project = ? ORDER BY ticket').all(query.workbenchProject);
  return rows.map((row) => toRow(row, query.fingerprint, query.now, query.withEvidence));
}

/** One ticket's capability result; a ticket never assessed (or not open) is unknown, `not_assessed`. */
export function capabilityOf(db: DatabaseSync, ticket: string, query: CapabilityQuery): CapabilityRow | { ticket: string; verdict: 'unknown'; reason: 'not_assessed' } {
  const row = db.prepare('SELECT * FROM capability_verdicts WHERE ticket = ? AND closed_at IS NULL').get(ticket.toUpperCase());
  return row === undefined ? { ticket: ticket.toUpperCase(), verdict: 'unknown', reason: 'not_assessed' } : toRow(row, query.fingerprint, query.now, query.withEvidence);
}

export interface WeeklyCapabilityReport {
  open: number;
  supported: number;
  unavailable: number;
  unknown: number;
  /** Fresh verdicts over open tickets, 0 to 1 (1 when nothing is open). */
  coverage: number;
  /** Runs that ended blocked this week on a capability the run lacked. */
  blockedOnCapability: number;
  /** Of those, tickets the preflight had said a run could do when the run started: the misses. */
  missed: string[];
  /** Runs that ended done this week on a ticket the preflight says a run cannot do: sampled incorrect blocks. */
  incorrectBlocks: string[];
}

/** The weekly review's predicted-versus-actual numbers for the routing follow-up. */
export function weeklyCapabilityReport(db: DatabaseSync, fingerprint: string, now: Date): WeeklyCapabilityReport {
  const rows = listCapabilities(db, { fingerprint, now, withEvidence: false });
  const count = (verdict: CapabilityVerdict): number => rows.filter((row) => row.verdict === verdict).length;
  const fresh = rows.filter((row) => row.freshness === 'fresh').length;
  const stored = new Map<string, { verdict: string; since: number }>();
  for (const row of db.prepare('SELECT ticket, verdict, changed_at FROM capability_verdicts').all()) {
    stored.set(String(row['ticket']), { verdict: String(row['verdict']), since: Date.parse(String(row['changed_at'])) });
  }
  // Only the verdict in force when the run started counts: one recomputed later (an edit, a rules change) is not compared.
  const verdictAtStart = (run: RecentRun): string | undefined => {
    const entry = stored.get(run.ticket.toUpperCase());
    return entry !== undefined && entry.since <= Date.parse(run.startedAt) ? entry.verdict : undefined;
  };
  const since = now.getTime() - WEEK_MS;
  const week = listRecentRuns(db, { limit: WEEKLY_RUNS_LIMIT }).filter((run) => Date.parse(run.endedAt) >= since);
  const capabilityBlocks = week.filter((run) => run.outcome === BLOCKED_OUTCOME && CAPABILITY_BLOCK.test(run.reason ?? ''));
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

/** The weekly digest's line; undefined when nothing was ever assessed and no run blocked on a capability. */
export function weeklyCapabilityLine(report: WeeklyCapabilityReport): string | undefined {
  if (report.open === 0 && report.blockedOnCapability === 0) return undefined;
  const parts = [
    `Capability check: ${report.open} open ${report.open === 1 ? 'ticket' : 'tickets'} (${report.supported} a run can do, ${report.unavailable} it cannot, ${report.unknown} unknown; ${Math.round(report.coverage * 100)}% checked in the last two hours)`,
    `${report.blockedOnCapability} ${report.blockedOnCapability === 1 ? 'run' : 'runs'} blocked this week on something a run cannot do${report.missed.length === 0 ? '' : ` (${report.missed.length} the check missed: ${sample(report.missed)})`}`,
    report.incorrectBlocks.length === 0 ? undefined : `${report.incorrectBlocks.length} flagged ${report.incorrectBlocks.length === 1 ? 'ticket' : 'tickets'} finished anyway (${sample(report.incorrectBlocks)})`,
  ];
  return `${parts.filter((part) => part !== undefined).join('; ')}.`;
}

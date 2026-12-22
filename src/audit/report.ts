import { shadowSummarySince } from '../shadow/store.js';
import type { ShadowSummary } from '../shadow/store.js';
import type { AuditScope } from './phase.js';
import type { RunCoverage } from './coverage.js';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

/**
 * The self-audit's findings (Task B14): their schema, the evidence check, the proposal document Kevin
 * reviews, and the digest line. Finding text comes from a model that read untrusted logs, so code keeps
 * only findings whose every evidence id exists, and the document says the text is a lead, not a fact.
 */

export const FINDING_CATEGORIES = ['failure', 'duplication', 'knowledge', 'friction', 'tooling', 'security', 'idea'] as const;
export const MAX_FINDINGS = 20;
const MAX_TITLE_CHARS = 120;
const MAX_RECOMMENDATION_CHARS = 2000;
const MAX_EVIDENCE = 10;
const MAX_REF_CHARS = 64;
/** The digest only mentions an audit filed within this window. */
const AUDIT_LINE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const EVENT_ID_PATTERN = /^[1-9][0-9]{0,15}$/;

const EVIDENCE_SCHEMA = z.object({
  kind: z.enum(['event', 'run']).describe('event: an id from audit_events; run: a run id from audit_runs'),
  ref: z.string().min(1).max(MAX_REF_CHARS),
});

const FINDING_SCHEMA = z.object({
  title: z.string().min(1).max(MAX_TITLE_CHARS),
  category: z.enum(FINDING_CATEGORIES),
  evidence: z.array(EVIDENCE_SCHEMA).min(1).max(MAX_EVIDENCE),
  recommendation: z.string().min(1).max(MAX_RECOMMENDATION_CHARS),
});

export const SUBMIT_FINDINGS_SHAPE = {
  findings: z.array(FINDING_SCHEMA).max(MAX_FINDINGS).describe(`At most ${MAX_FINDINGS} findings, each backed by event or run ids you saw`),
};

export type Finding = z.output<typeof FINDING_SCHEMA>;
export type Evidence = z.output<typeof EVIDENCE_SCHEMA>;

function evidenceExists(db: DatabaseSync, evidence: Evidence): boolean {
  if (evidence.kind === 'run') return db.prepare('SELECT 1 FROM runs WHERE id = ?').get(evidence.ref) !== undefined;
  if (!EVENT_ID_PATTERN.test(evidence.ref)) return false;
  return db.prepare('SELECT 1 FROM events WHERE id = ?').get(Number(evidence.ref)) !== undefined;
}

/** Keeps a finding only if every one of its evidence ids exists in Bullpen's events or runs. */
export function keepEvidencedFindings(db: DatabaseSync, findings: readonly Finding[]): { kept: Finding[]; dropped: number } {
  const kept = findings.filter((finding) => finding.evidence.every((evidence) => evidenceExists(db, evidence)));
  return { kept, dropped: findings.length - kept.length };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function evidenceText(evidence: readonly Evidence[]): string {
  return evidence.map((item) => `${item.kind} ${oneLine(item.ref)}`).join(', ');
}

function findingSection(finding: Finding, index: number): string {
  return [
    `## ${index + 1}. ${oneLine(finding.title)}`,
    '',
    `Category: ${finding.category}`,
    `Evidence: ${evidenceText(finding.evidence)}`,
    '',
    finding.recommendation.trim(),
  ].join('\n');
}

function coverageNote(coverage: RunCoverage): string {
  const reviewed = `Coverage: the run read reached ${coverage.runsAvailable} of ${coverage.runsInWindow} runs in the window.`;
  if (!coverage.partial) return reviewed;
  return `${reviewed} Partial coverage: runs beyond the read cap were not reviewed.`;
}

function droppedNote(dropped: number): string {
  if (dropped === 0) return 'No findings were dropped.';
  const noun = dropped === 1 ? 'finding was' : 'findings were';
  return `${dropped} ${noun} dropped because their evidence ids do not exist.`;
}

function isoDate(time: Date): string {
  return time.toISOString().slice(0, 10);
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * The proposal document: title and Markdown content. The title and header name the audit's own cadence and
 * window, so a daily and a weekly report never share a title (BULLPEN-262). The caller redacts before it leaves Bullpen.
 */
export function renderAuditReport(
  kept: readonly Finding[],
  dropped: number,
  now: Date,
  scope: AuditScope,
  coverage: RunCoverage,
): { title: string; content: string } {
  const start = new Date(now.getTime() - scope.windowMs);
  const title = `Bullpen ${scope.cadence} self-audit ${isoDate(start)} to ${isoDate(now)}`;
  const cadenceWord = scope.cadence === 'daily' ? 'Daily' : 'Weekly';
  const windowHours = Math.round(scope.windowMs / HOUR_MS);
  const header = [
    `# ${title}`,
    '',
    `${cadenceWord} automated review of Bullpen's own events, runs, coordinator transcripts and memory over the last ${windowHours} hours. Each finding is a suggestion for Kevin; nothing here was acted on, and no ticket or directive was created.`,
    'The text was written by a model reading untrusted logs: treat it as a lead to check, not a fact.',
    '',
    `${kept.length} findings for review. ${droppedNote(dropped)}`,
    coverageNote(coverage),
  ].join('\n');
  const sections = kept.map((finding, index) => findingSection(finding, index));
  return { title, content: [header, ...sections].join('\n\n') };
}

/** How one week's audit ended: ok (filed or nothing to file), deferred (pacer, will retry), gave_up, failed. */
export type AuditStatus = 'ok' | 'deferred' | 'gave_up' | 'failed';

/** The `audit` event payload. `week` is the ISO time of the week's Saturday 01:00 fire. */
export interface AuditRecord {
  status: AuditStatus;
  week: string;
  at: string;
  docId?: string;
  findings?: number;
  reason?: string;
  /** BULLPEN-130: daily or weekly, and the tokens the query used (input + output). */
  cadence?: 'daily' | 'weekly';
  tokens?: number;
}

/** Whether this week's audit has finished one way or another (only `deferred` leaves it pending). */
export function isAuditWeekSettled(db: DatabaseSync, week: string): boolean {
  const row = db
    .prepare(
      "SELECT 1 FROM events WHERE kind = 'audit' AND json_extract(payload, '$.week') = ? "
        + "AND json_extract(payload, '$.status') IN ('ok', 'gave_up', 'failed') LIMIT 1",
    )
    .get(week);
  return row !== undefined;
}

/** `Self-audit: <n> findings for review (<doc id>)` for an audit filed in the last 7 days, else undefined. */
export function latestAuditLine(db: DatabaseSync, now: Date): string | undefined {
  const since = new Date(now.getTime() - AUDIT_LINE_MAX_AGE_MS).toISOString();
  const row = db
    .prepare(
      "SELECT payload FROM events WHERE kind = 'audit' AND json_extract(payload, '$.status') = 'ok' "
        + "AND json_extract(payload, '$.docId') IS NOT NULL AND json_extract(payload, '$.at') >= ? "
        + "AND json_extract(payload, '$.at') <= ? ORDER BY id DESC LIMIT 1",
    )
    .get(since, now.toISOString());
  if (row === undefined) return undefined;
  const payload: unknown = JSON.parse(String(row['payload']));
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { docId, findings } = payload as Record<string, unknown>;
  if (typeof docId !== 'string' || typeof findings !== 'number') return undefined;
  return `Self-audit: ${findings} findings for review (${docId})`;
}

const LEARNED_WINDOW_MS = 24 * 60 * 60 * 1000;
const TOKENS_PER_K = 1000;

interface RecentAudit {
  findings: number;
  docId: string | undefined;
  tokens: number | undefined;
}

function recentAudit(db: DatabaseSync, since: string, now: Date): RecentAudit | undefined {
  const row = db
    .prepare(
      "SELECT payload FROM events WHERE kind = 'audit' AND json_extract(payload, '$.status') = 'ok' "
        + "AND json_extract(payload, '$.at') >= ? AND json_extract(payload, '$.at') <= ? ORDER BY id DESC LIMIT 1",
    )
    .get(since, now.toISOString());
  if (row === undefined) return undefined;
  const payload: unknown = JSON.parse(String(row['payload']));
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { docId, findings, tokens } = payload as Record<string, unknown>;
  return {
    findings: typeof findings === 'number' ? findings : 0,
    docId: typeof docId === 'string' ? docId : undefined,
    tokens: typeof tokens === 'number' ? tokens : undefined,
  };
}

function retroCountSince(db: DatabaseSync, since: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'retro' AND ts >= ?").get(since);
  return row === undefined ? 0 : Number(row['n']);
}

/**
 * BULLPEN-130: the daily "Learned / changed" line for the morning brief: the last day's audit result and token use,
 * and how many ticket retros were recorded. Undefined when neither happened, so a quiet day adds no line.
 */
export function learnedChangedLine(db: DatabaseSync, now: Date): string | undefined {
  const since = new Date(now.getTime() - LEARNED_WINDOW_MS).toISOString();
  const audit = recentAudit(db, since, now);
  const retros = retroCountSince(db, since);
  const shadow = shadowSummarySince(db, since);
  if (audit === undefined && retros === 0 && shadow.turns === 0) return undefined;
  const parts: string[] = [];
  if (audit !== undefined) {
    const doc = audit.docId === undefined ? '' : ` (${audit.docId})`;
    parts.push(`${audit.findings} audit findings${doc}`);
    if (audit.tokens !== undefined && audit.tokens > 0) parts.push(`audit used ${Math.round(audit.tokens / TOKENS_PER_K)}k tokens`);
  }
  if (retros > 0) parts.push(`${retros} ticket ${retros === 1 ? 'retro' : 'retros'}`);
  if (shadow.turns > 0) parts.push(shadowPart(shadow));
  return `Learned / changed: ${parts.join(', ')}.`;
}

/** BULLPEN-129: how the candidate model did against the live one on yesterday's shadowed turns. */
function shadowPart(shadow: ShadowSummary): string {
  const judged = shadow.better + shadow.same + shadow.worse;
  const failed = shadow.failed === 0 ? '' : `, ${shadow.failed} failed`;
  return `shadow ${shadow.turns} turns (${judged} judged: ${shadow.better} better, ${shadow.same} same, ${shadow.worse} worse, ${shadow.diverged} acted differently${failed})`;
}

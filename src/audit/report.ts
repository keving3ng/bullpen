import { shadowSummarySince } from '../shadow/store.js';
import type { ShadowSummary } from '../shadow/store.js';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { RunCoverage } from './coverage.js';
import { LESSON_PROPOSAL_SCHEMA, MAX_PROPOSED_LESSONS } from '../lessons/propose.js';
import { MAX_TEST_REVIEWS, TEST_REVIEW_SCHEMA } from './test-review.js';
import { DOCUMENT_DECISIONS } from '../documents/review-rule.js';
import type { FindingAction } from './tickets.js';
import { FINDING_ID_PATTERN } from './findings-lifecycle.js';
import type { DatedEvidence, FindingObservation, FindingState, FindingRelease, FixDecision, LifecyclePlan } from './findings-lifecycle.js';

export const FINDING_CATEGORIES = ['failure', 'duplication', 'knowledge', 'friction', 'tooling', 'security', 'idea'] as const;
export const MAX_FINDINGS = 3;
export const MAX_VERIFIED_FIXES = 20;
const TICKET_ID_PATTERN = /^[A-Z][A-Z0-9]*-[0-9]+$/;
const MAX_TITLE_CHARS = 120;
const MAX_RECOMMENDATION_CHARS = 2000;
const MAX_EVIDENCE = 10;
const MAX_REF_CHARS = 64;
const AUDIT_LINE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const EVENT_ID_PATTERN = /^[1-9][0-9]{0,15}$/;

export const EVIDENCE_SCHEMA = z.object({
  kind: z.enum(['event', 'run']).describe('event: an id from audit_events; run: a run id from audit_runs'),
  ref: z.string().min(1).max(MAX_REF_CHARS),
});

const FINDING_ID_SCHEMA = z.string().regex(FINDING_ID_PATTERN, 'not a finding id (AF- and 10 hex)');

export const FINDING_SCHEMA = z.object({
  finding_id: FINDING_ID_SCHEMA.optional()
    .describe('The id of a known finding (from the list in your prompt) when this is the same issue with the same cause; omit for a new one'),
  title: z.string().trim().min(1).max(MAX_TITLE_CHARS),
  category: z.enum(FINDING_CATEGORIES),
  evidence: z.array(EVIDENCE_SCHEMA).min(1).max(MAX_EVIDENCE),
  recommendation: z.string().min(1).max(MAX_RECOMMENDATION_CHARS),
  existing_ticket: z.string().regex(TICKET_ID_PATTERN, 'not a ticket id').optional()
    .describe('An open ticket from audit_open_tickets that already covers this problem; it is updated instead of filing another'),
  decision: z.enum(DOCUMENT_DECISIONS).optional()
    .describe('What acting on this finding needs Kevin to decide: money, security or access, something public or a launch, product direction, or a standing approval. none: no such decision. Omit when unsure'),
});

export const VERIFIED_FIX_SCHEMA = z.object({
  finding_id: FINDING_ID_SCHEMA,
  evidence: z.array(EVIDENCE_SCHEMA).min(1).max(MAX_EVIDENCE)
    .describe('Event or run ids dated after the finding\'s last evidence that show the issue no longer happens'),
});

export const SUBMIT_FINDINGS_SHAPE = {
  findings: z.array(FINDING_SCHEMA).max(MAX_FINDINGS).describe(`At most ${MAX_FINDINGS} findings, each backed by event or run ids you saw`),
  verified_fixes: z.array(VERIFIED_FIX_SCHEMA).max(MAX_VERIFIED_FIXES).optional()
    .describe('Known findings you checked and found fixed, each with evidence that the fix holds. Not seeing an issue is not a fix: leave it out.'),
  lessons: z.array(LESSON_PROPOSAL_SCHEMA).max(MAX_PROPOSED_LESSONS).optional()
    .describe('Problems that retro events report repeatedly, for Kevin to turn into guidance'),
  test_reviews: z.array(TEST_REVIEW_SCHEMA).max(MAX_TEST_REVIEWS).optional()
    .describe('One verdict per sampled changed test listed in your prompt; omit when none is listed'),
};

export type Finding = z.output<typeof FINDING_SCHEMA>;
export type VerifiedFix = z.output<typeof VERIFIED_FIX_SCHEMA>;
export type Evidence = z.output<typeof EVIDENCE_SCHEMA>;

export function evidenceExists(db: DatabaseSync, evidence: Evidence): boolean {
  if (evidence.kind === 'run') return db.prepare('SELECT 1 FROM runs WHERE id = ?').get(evidence.ref) !== undefined;
  if (!EVENT_ID_PATTERN.test(evidence.ref)) return false;
  return db.prepare('SELECT 1 FROM events WHERE id = ?').get(Number(evidence.ref)) !== undefined;
}

export function keepEvidencedFindings(db: DatabaseSync, findings: readonly Finding[]): { kept: Finding[]; dropped: number } {
  const kept = findings.filter((finding) => finding.evidence.every((evidence) => evidenceExists(db, evidence)));
  return { kept, dropped: findings.length - kept.length };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function evidenceText(evidence: readonly DatedEvidence[]): string {
  return evidence.map((item) => `${item.kind} ${oneLine(item.ref)}${item.at === undefined ? '' : ` (${item.at})`}`).join(', ');
}

const STATE_WORDS: Record<FindingState, string> = {
  new: 'new',
  open: 'open, seen before',
  waiting: 'waiting on a linked task',
  handled: 'a fix is agreed',
  resolved: 'resolved earlier; this evidence predates the fix',
  reopened: 'reopened after a fix',
};

function historyLine(observation: FindingObservation): string {
  const previous = observation.previous;
  if (previous === undefined) return 'First observed in this report.';
  const reports = previous.reports + 1;
  const recurrence = observation.recurrence ? ' New evidence since the last report: it recurred.' : ' Same evidence as an earlier report (overlapping window).';
  const regression = observation.regression ? ' It came back after a verified fix.' : '';
  return `First observed ${previous.firstSeen}, now in ${reports} reports.${recurrence}${regression}`;
}

function findingSection(observation: FindingObservation, index: number, action: FindingAction | undefined): string {
  const { finding } = observation;
  const tickets = observation.tickets.length === 0 ? [] : [`Linked tasks: ${observation.tickets.join(', ')}`];
  return [
    `## ${index + 1}. ${oneLine(finding.title)}`,
    '',
    `Finding: ${observation.id} (${STATE_WORDS[observation.next]})`,
    `Category: ${finding.category}`,
    `Decision for Kevin: ${(finding.decision ?? 'not stated').replaceAll('_', ' ')}`,
    historyLine(observation),
    ...(action === undefined ? [] : [`Action: ${action.ticket ?? 'none'} (${action.note})`]),
    ...tickets,
    `Evidence: ${evidenceText(observation.evidence)}`,
    '',
    finding.recommendation.trim(),
  ].join('\n');
}

function fixLine(fix: FixDecision): string {
  if (fix.accepted) return `- ${fix.id}: resolved, verified by ${evidenceText(fix.evidence)}`;
  return `- ${fix.id}: not resolved (${fix.reason ?? 'refused'})`;
}

function fixesSection(fixes: readonly FixDecision[]): string[] {
  if (fixes.length === 0) return [];
  return [['## Verified fixes', '', ...fixes.map(fixLine)].join('\n')];
}

function releasesSection(releases: readonly FindingRelease[]): string[] {
  if (releases.length === 0) return [];
  const lines = releases.map((release) => `- ${release.id}: ${release.next}, linked tasks ${release.tickets.join(', ')} are no longer blocked or waiting`);
  return [['## No longer waiting', '', ...lines].join('\n')];
}

function droppedNote(dropped: number): string {
  if (dropped === 0) return 'No findings were dropped.';
  const noun = dropped === 1 ? 'finding was' : 'findings were';
  return `${dropped} ${noun} dropped because their evidence ids do not exist.`;
}

function coverageNote(coverage: RunCoverage): string {
  const runs = `Coverage: read ${coverage.runsRead} of ${coverage.runsInWindow} runs and ${coverage.eventsRead} of ${coverage.eventsInWindow} events in the window.`;
  if (!coverage.partial) return runs;
  return `${runs} Partial coverage: what was not read was not reviewed, so no finding was marked resolved from it.`;
}

function countsLine(counts: Record<FindingState, number>): string {
  const agreed = counts.handled === 0 ? '' : ` ${counts.handled} have an agreed fix.`;
  return `Findings to date: ${counts.new} new, ${counts.open} open, ${counts.waiting} waiting, ${counts.resolved} resolved, ${counts.reopened} reopened.${agreed}`;
}

const CADENCE_WORDS = { daily: 'Daily', weekly: 'Weekly' } as const;

export function renderAuditReport(
  plan: LifecyclePlan,
  dropped: number,
  coverage: RunCoverage,
  counts: Record<FindingState, number>,
  review?: string,
  lessons?: string,
  actions: ReadonlyMap<string, FindingAction> = new Map(),
): { title: string; content: string } {
  const { window } = plan;
  const title = `Leon's ${window.cadence} review, ${window.start} to ${window.end}`;
  const header = [
    `# ${title}`,
    '',
    `${CADENCE_WORDS[window.cadence]} automated review of Bullpen's own events, runs, coordinator transcripts and memory from ${window.start} to ${window.end}. Each finding was filed as a ticket or added to an open one; no directive was created and nothing was started.`,
    'The text was written by a model reading untrusted logs: treat it as a lead to check, not a fact.',
    '',
    `${plan.observations.length} findings. ${droppedNote(dropped)}`,
    coverageNote(coverage),
    countsLine(counts),
  ].join('\n');
  const sections = plan.observations.map((observation, index) => findingSection(observation, index, actions.get(observation.id)));
  const extras = [review, lessons].filter((section) => section !== undefined);
  return { title, content: [header, ...extras, ...sections, ...fixesSection(plan.fixes), ...releasesSection(plan.releases)].join('\n\n') };
}

export type AuditStatus = 'ok' | 'deferred' | 'gave_up' | 'failed';

export interface AuditRecord {
  status: AuditStatus;
  week: string;
  at: string;
  docId?: string;
  findings?: number;
  review?: boolean;
  reason?: string;
  cadence?: 'daily' | 'weekly';
  tokens?: number;
}

export function isAuditWeekSettled(db: DatabaseSync, week: string): boolean {
  const row = db
    .prepare(
      "SELECT 1 FROM events WHERE kind = 'audit' AND json_extract(payload, '$.week') = ? "
        + "AND json_extract(payload, '$.status') IN ('ok', 'gave_up', 'failed') LIMIT 1",
    )
    .get(week);
  return row !== undefined;
}

const SUCCESSFUL_REVIEW = "(kind = 'audit' OR (kind = 'report' AND json_extract(payload, '$.report') = 'weekly-patterns-report')) "
  + "AND json_extract(payload, '$.status') = 'ok'";

export function latestAuditLine(db: DatabaseSync, now: Date): string | undefined {
  const since = new Date(now.getTime() - AUDIT_LINE_MAX_AGE_MS).toISOString();
  const row = db
    .prepare(
      `SELECT kind, payload FROM events WHERE ${SUCCESSFUL_REVIEW} `
        + "AND json_extract(payload, '$.docId') IS NOT NULL AND json_extract(payload, '$.at') >= ? "
        + "AND json_extract(payload, '$.at') <= ? ORDER BY id DESC LIMIT 1",
    )
    .get(since, now.toISOString());
  if (row === undefined) return undefined;
  const payload: unknown = JSON.parse(String(row['payload']));
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { docId, findings, review } = payload as Record<string, unknown>;
  if (typeof docId !== 'string' || typeof findings !== 'number') return undefined;
  if (row['kind'] === 'report') return `Weekly patterns report: ${findings} findings (${docId})`;
  return `Weekly review: ${findings} findings${review === false ? ', no decision needed' : ' for review'} (${docId})`;
}

const LEARNED_WINDOW_MS = 24 * 60 * 60 * 1000;
const TOKENS_PER_K = 1000;

interface RecentAudit {
  source: 'audit' | 'report';
  findings: number;
  docId: string | undefined;
  tokens: number | undefined;
}

function recentAudit(db: DatabaseSync, since: string, now: Date): RecentAudit | undefined {
  const row = db
    .prepare(
      `SELECT kind, payload FROM events WHERE ${SUCCESSFUL_REVIEW} `
        + "AND json_extract(payload, '$.at') >= ? AND json_extract(payload, '$.at') <= ? ORDER BY id DESC LIMIT 1",
    )
    .get(since, now.toISOString());
  if (row === undefined) return undefined;
  const payload: unknown = JSON.parse(String(row['payload']));
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { docId, findings, tokens } = payload as Record<string, unknown>;
  return {
    source: row['kind'] === 'report' ? 'report' : 'audit',
    findings: typeof findings === 'number' ? findings : 0,
    docId: typeof docId === 'string' ? docId : undefined,
    tokens: typeof tokens === 'number' ? tokens : undefined,
  };
}

function retroCountSince(db: DatabaseSync, since: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'retro' AND ts >= ?").get(since);
  return row === undefined ? 0 : Number(row['n']);
}

export function learnedChangedLine(db: DatabaseSync, now: Date): string | undefined {
  const since = new Date(now.getTime() - LEARNED_WINDOW_MS).toISOString();
  const audit = recentAudit(db, since, now);
  const retros = retroCountSince(db, since);
  const shadow = shadowSummarySince(db, since);
  if (audit === undefined && retros === 0 && shadow.turns === 0) return undefined;
  const parts: string[] = [];
  if (audit !== undefined) {
    const doc = audit.docId === undefined ? '' : ` (${audit.docId})`;
    parts.push(`${audit.findings} ${audit.source} findings${doc}`);
    if (audit.tokens !== undefined && audit.tokens > 0) parts.push(`${audit.source} used ${Math.round(audit.tokens / TOKENS_PER_K)}k tokens`);
  }
  if (retros > 0) parts.push(`${retros} ticket ${retros === 1 ? 'retro' : 'retros'}`);
  if (shadow.turns > 0) parts.push(shadowPart(shadow));
  return `Learned / changed: ${parts.join(', ')}.`;
}

function shadowPart(shadow: ShadowSummary): string {
  const judged = shadow.better + shadow.same + shadow.worse;
  const failed = shadow.failed === 0 ? '' : `, ${shadow.failed} failed`;
  return `shadow ${shadow.turns} turns (${judged} judged: ${shadow.better} better, ${shadow.same} same, ${shadow.worse} worse, ${shadow.diverged} acted differently${failed})`;
}

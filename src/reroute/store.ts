import type { DatabaseSync } from 'node:sqlite';
import type { ExplainedWhy, ReroutePlan } from './policy.js';

export const TRANSFER_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_TRANSFERS_PER_TICKET = 3;

export type RecommendationOutcome = 'confirmed' | 'false_block' | 'misroute' | 'unverified' | 'superseded';
export type OpenTransferState = 'reserved' | 'offered' | 'accepted' | 'returning';
export type EndedTransferState = 'completed' | 'closed' | 'returned' | 'misrouted' | 'rolled_back' | 'failed';

export interface Recommendation {
  id: number;
  ticket: string;
  workbenchProject: string;
  version: number;
  textFingerprint: string;
  reasons: string[];
  agent?: string;
  why?: ExplainedWhy;
  explanation?: string;
  waitingOn?: string;
  createdAt: string;
  explainedAt?: string;
  outcome?: RecommendationOutcome;
  settledAt?: string;
}

export interface Transfer {
  id: number;
  recommendation: number;
  ticket: string;
  agent: string;
  textFingerprint: string;
  state: OpenTransferState | EndedTransferState;
  endsAs?: EndedTransferState;
  detail?: string;
  createdAt: string;
  offeredAt?: string;
  acceptedAt?: string;
  endedAt?: string;
}

function optional<K extends string, T extends string>(key: K, value: unknown): Partial<Record<K, T>> {
  return typeof value === 'string' ? { [key]: value as T } as Partial<Record<K, T>> : {};
}

function toRecommendation(row: Record<string, unknown>): Recommendation {
  return {
    id: Number(row['id']),
    ticket: String(row['ticket']),
    workbenchProject: String(row['workbench_project']),
    version: Number(row['version']),
    textFingerprint: String(row['text_fingerprint']),
    reasons: String(row['reasons']).split(','),
    ...(row['agent'] === '' ? {} : { agent: String(row['agent']) }),
    ...optional<'why', ExplainedWhy>('why', row['why']),
    ...optional('explanation', row['explanation']),
    ...optional('waitingOn', row['waiting_on']),
    createdAt: String(row['created_at']),
    ...optional('explainedAt', row['explained_at']),
    ...optional<'outcome', RecommendationOutcome>('outcome', row['outcome']),
    ...optional('settledAt', row['settled_at']),
  };
}

function toTransfer(row: Record<string, unknown>): Transfer {
  return {
    id: Number(row['id']),
    recommendation: Number(row['recommendation']),
    ticket: String(row['ticket']),
    agent: String(row['agent']),
    textFingerprint: String(row['text_fingerprint']),
    state: String(row['state']) as Transfer['state'],
    ...optional<'endsAs', EndedTransferState>('endsAs', row['ends_as']),
    ...optional('detail', row['detail']),
    createdAt: String(row['created_at']),
    ...optional('offeredAt', row['offered_at']),
    ...optional('acceptedAt', row['accepted_at']),
    ...optional('endedAt', row['ended_at']),
  };
}

export interface NewRecommendation {
  ticket: string;
  workbenchProject: string;
  version: number;
  textFingerprint: string;
  reasons: readonly string[];
  plan: ReroutePlan;
}

export function recordRecommendation(db: DatabaseSync, input: NewRecommendation, now: Date): { recommendation: Recommendation; isNew: boolean } {
  const { plan } = input;
  const agent = plan.kind === 'route' ? plan.agent : '';
  const why = plan.kind === 'explain' ? plan.why : '';
  const reasons = input.reasons.join(',');
  const key = [input.ticket.toUpperCase(), input.textFingerprint, reasons, agent, why] as const;
  const inserted = db.prepare(`INSERT OR IGNORE INTO reroute_recommendations (ticket, text_fingerprint, reasons, agent, why, workbench_project, version, explanation, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(...key, input.workbenchProject, input.version, plan.kind === 'explain' ? plan.explanation : null, now.toISOString());
  const row = db.prepare('SELECT * FROM reroute_recommendations WHERE ticket = ? AND text_fingerprint = ? AND reasons = ? AND agent = ? AND why = ?').get(...key);
  if (row === undefined) throw new Error(`recommendation for ${input.ticket} was not stored`);
  return { recommendation: toRecommendation(row), isNew: inserted.changes === 1 };
}

export function unsettledRecommendations(db: DatabaseSync): Recommendation[] {
  return db.prepare('SELECT * FROM reroute_recommendations WHERE outcome IS NULL ORDER BY id').all().map(toRecommendation);
}

export function recommendationsSince(db: DatabaseSync, since: Date): Recommendation[] {
  return db.prepare('SELECT * FROM reroute_recommendations WHERE created_at >= ? OR settled_at >= ? ORDER BY id DESC').all(since.toISOString(), since.toISOString()).map(toRecommendation);
}

export function firstRecommendationAt(db: DatabaseSync): string | undefined {
  const value = db.prepare("SELECT MIN(created_at) AS at FROM reroute_recommendations WHERE agent != ''").get()?.['at'];
  return typeof value === 'string' ? value : undefined;
}

export function settleRecommendation(db: DatabaseSync, id: number, outcome: RecommendationOutcome, now: Date): void {
  db.prepare('UPDATE reroute_recommendations SET outcome = ?, settled_at = ? WHERE id = ? AND outcome IS NULL').run(outcome, now.toISOString(), id);
}

export function setWaitingOn(db: DatabaseSync, id: number, waitingOn: string | undefined): void {
  db.prepare('UPDATE reroute_recommendations SET waiting_on = ? WHERE id = ?').run(waitingOn ?? null, id);
}

export function markExplained(db: DatabaseSync, id: number, now: Date): void {
  db.prepare('UPDATE reroute_recommendations SET explained_at = ? WHERE id = ?').run(now.toISOString(), id);
}

export function reserveTransfer(db: DatabaseSync, recommendation: Recommendation, agent: string, now: Date): Transfer | undefined {
  const at = now.toISOString();
  const since = new Date(now.getTime() - TRANSFER_WINDOW_MS).toISOString();
  const inserted = db.prepare(`INSERT OR IGNORE INTO reroute_transfers (recommendation, ticket, agent, text_fingerprint, state, created_at)
    SELECT ?, ?, ?, ?, 'reserved', ? WHERE (SELECT COUNT(*) FROM reroute_transfers WHERE ticket = ? AND created_at >= ?) < ?`)
    .run(recommendation.id, recommendation.ticket, agent, recommendation.textFingerprint, at, recommendation.ticket, since, MAX_TRANSFERS_PER_TICKET);
  if (inserted.changes !== 1) return undefined;
  const row = db.prepare('SELECT * FROM reroute_transfers WHERE id = ?').get(Number(inserted.lastInsertRowid));
  return row === undefined ? undefined : toTransfer(row);
}

export function agentsTried(db: DatabaseSync, ticket: string, textFingerprint: string): Set<string> {
  const rows = db.prepare('SELECT DISTINCT agent FROM reroute_transfers WHERE ticket = ? AND text_fingerprint = ? AND offered_at IS NOT NULL AND ended_at IS NOT NULL').all(ticket.toUpperCase(), textFingerprint);
  return new Set(rows.map((row) => String(row['agent'])));
}

export function openTransfers(db: DatabaseSync): Transfer[] {
  return db.prepare('SELECT * FROM reroute_transfers WHERE ended_at IS NULL ORDER BY id').all().map(toTransfer);
}

export function transfersSince(db: DatabaseSync, since: Date): Transfer[] {
  return db.prepare('SELECT * FROM reroute_transfers WHERE ended_at IS NULL OR ended_at >= ? ORDER BY id DESC').all(since.toISOString()).map(toTransfer);
}

export function moveTransfer(db: DatabaseSync, id: number, state: 'offered' | 'accepted', now: Date): void {
  const column = state === 'offered' ? 'offered_at' : 'accepted_at';
  db.prepare(`UPDATE reroute_transfers SET state = ?, ends_as = NULL, detail = NULL, ${column} = ? WHERE id = ? AND ended_at IS NULL`).run(state, now.toISOString(), id);
}

export function startReturn(db: DatabaseSync, id: number, endsAs: EndedTransferState, detail: string): void {
  db.prepare("UPDATE reroute_transfers SET state = 'returning', ends_as = ?, detail = ? WHERE id = ? AND ended_at IS NULL").run(endsAs, detail, id);
}

export function endTransfer(db: DatabaseSync, id: number, state: EndedTransferState, detail: string, now: Date): void {
  db.prepare('UPDATE reroute_transfers SET state = ?, detail = ?, ended_at = ? WHERE id = ? AND ended_at IS NULL').run(state, detail, now.toISOString(), id);
}

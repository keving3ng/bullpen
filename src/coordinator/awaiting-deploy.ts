import type { DatabaseSync } from 'node:sqlite';
import { kegTellsItself } from '../selfdeploy/submit.js';
import type { SelfDeployStatus } from '../selfdeploy/submit.js';
import type { Decision } from './finalize.js';
import type { EditResult, Notice } from '../messaging/notifier.js';
import { offersRetry, parkNotice, parkNoticeRef, resolutionNotice, resolvedParkText } from '../messaging/self-deploy-notices.js';
import type { TicketAbout } from '../messaging/self-deploy-notices.js';
import { AWAITING_DEPLOY_STATUS } from '../store/runs.js';
import { ticketSummary } from '../store/ticket-summaries.js';
import type { SelfDeployResolution } from '../messaging/self-deploy-notices.js';
import { evaluateSelfDeploy, parseDiffStat } from './self-deploy-record.js';
import type { SelfDeployFacts, SelfDeployRecord, SelfDeployStep } from './self-deploy-record.js';
import { errorMessage } from '../errors.js';

export const SELF_DEPLOY_UNREACHABLE_LIMIT_MS = 60 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 0;

const AWAITING_COLUMNS = 'id, project, ticket, claim_token, worktree, started_at, keg_credential_id, '
  + 'self_deploy_id, self_deploy_commit, self_deploy_since, self_deploy_unreachable_since, self_deploy_parked_at, self_deploy_diff';

export interface AwaitingRow {
  id: string;
  project: string;
  ticket: string;
  claim_token: string | null;
  worktree: string | null;
  started_at: string;
  keg_credential_id: string | null;
  self_deploy_id: string;
  self_deploy_commit: string;
  self_deploy_since: string | null;
  self_deploy_unreachable_since: string | null;
  self_deploy_parked_at: string | null;
  self_deploy_diff: string | null;
}

export type AwaitingDecision = Extract<Decision, { kind: 'done' | 'blocked' | 'lost_claim' }>;
type BlockedDecision = Extract<Decision, { kind: 'blocked' }>;

export interface AwaitingDeployHost {
  db: DatabaseSync;
  now: () => Date;
  intervalMs: number;
  readSelfDeploy: (id: string) => Promise<SelfDeployStatus>;
  finish: (row: AwaitingRow, decision: AwaitingDecision) => Promise<'ended' | 'unread'>;
  park: (row: AwaitingRow, decision: BlockedDecision) => Promise<boolean>;
  renewClaim: (row: AwaitingRow) => Promise<'ok' | 'lost'>;
  logError: (row: AwaitingRow | undefined, stage: string, message: string) => void;
  notify?: (notice: Notice) => Promise<unknown>;
  editNotice?: (ref: string, update: (sentText: string) => string) => Promise<readonly EditResult[]>;
  ticketTitle?: (row: AwaitingRow) => Promise<string | undefined>;
  codePrefixes?: readonly string[];
}

export class AwaitingDeploys {
  private readonly host: AwaitingDeployHost;
  private timer: NodeJS.Timeout | undefined;
  private firstCheck: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  private readonly sending = new Set<string>();

  constructor(host: AwaitingDeployHost) {
    this.host = host;
  }

  adopt(runId: string, record: SelfDeployRecord): void {
    const diff = record.diff === undefined ? null : JSON.stringify(record.diff);
    this.host.db
      .prepare('UPDATE runs SET status = ?, self_deploy_id = ?, self_deploy_commit = ?, self_deploy_since = ?, self_deploy_diff = COALESCE(?, self_deploy_diff) WHERE id = ?')
      .run(AWAITING_DEPLOY_STATUS, record.selfDeployId, record.commitSha, this.host.now().toISOString(), diff, runId);
  }

  markUnreachable(runId: string): void {
    this.host.db.prepare('UPDATE runs SET self_deploy_unreachable_since = ? WHERE id = ?').run(this.host.now().toISOString(), runId);
  }

  rows(): AwaitingRow[] {
    return this.host.db
      .prepare(`SELECT ${AWAITING_COLUMNS} FROM runs WHERE status = ? AND self_deploy_id IS NOT NULL AND self_deploy_commit IS NOT NULL`)
      .all(AWAITING_DEPLOY_STATUS) as unknown as AwaitingRow[];
  }

  row(runId: string): AwaitingRow | undefined {
    return this.rows().find((row) => row.id === runId);
  }

  start(): void {
    if (this.timer !== undefined || this.rows().length === 0) return;
    this.firstCheck = setTimeout(() => void this.recheck(), FIRST_CHECK_DELAY_MS);
    this.firstCheck.unref();
    this.timer = setInterval(() => void this.recheck(), this.host.intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.clearTimers();
    await this.inFlight;
  }

  recheck(): Promise<void> {
    if (this.inFlight !== undefined) return this.inFlight;
    this.inFlight = this.checkAll().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  async apply(row: AwaitingRow, step: SelfDeployStep, kegTells = false): Promise<void> {
    if (step.kind === 'finish') {
      await this.finishRow(row, step.decision, kegTells);
      return;
    }
    if (step.kind === 'park') {
      await this.parkRow(row, step.decision);
      return;
    }
    if (step.restartClock) this.update(row.id, 'self_deploy_since', this.host.now().toISOString());
    await this.keepClaim(row);
  }

  private clearTimers(): void {
    clearTimeout(this.firstCheck);
    clearInterval(this.timer);
    this.firstCheck = undefined;
    this.timer = undefined;
  }

  private async checkAll(): Promise<void> {
    try {
      for (const row of this.rows()) await this.check(row);
      if (this.rows().length === 0) this.clearTimers();
    } catch (error) {
      this.logQuietly(errorMessage(error));
    }
  }

  private logQuietly(message: string): void {
    try {
      this.host.logError(undefined, 'self_deploy_check', message);
    } catch {
      return;
    }
  }

  private async check(row: AwaitingRow): Promise<void> {
    let view: SelfDeployStatus;
    try {
      view = await this.host.readSelfDeploy(row.self_deploy_id);
    } catch (error) {
      await this.unreachable(row, error);
      return;
    }
    if (row.self_deploy_unreachable_since !== null) this.update(row.id, 'self_deploy_unreachable_since', null);
    const kegTells = kegTellsItself({ state: view.state, watchResult: view.watch_result, description: view.description });
    await this.apply(row, evaluateSelfDeploy(view, factsOf(row), this.host.now().getTime()), kegTells);
  }

  private async unreachable(row: AwaitingRow, error: unknown): Promise<void> {
    const message = errorMessage(error);
    this.host.logError(row, 'self_deploy_check', message);
    const since = row.self_deploy_unreachable_since ?? this.host.now().toISOString();
    if (row.self_deploy_unreachable_since === null) this.update(row.id, 'self_deploy_unreachable_since', since);
    if (this.host.now().getTime() - Date.parse(since) < SELF_DEPLOY_UNREACHABLE_LIMIT_MS) {
      await this.keepClaim(row);
      return;
    }
    await this.finishRow(row, { kind: 'blocked', reason: `could not read self-deploy ${row.self_deploy_id} from Keg for an hour: ${message}` });
  }

  private async parkRow(row: AwaitingRow, decision: BlockedDecision): Promise<void> {
    if (!(await this.host.park(row, decision))) {
      await this.keepClaim(row);
      return;
    }
    this.host.db
      .prepare('UPDATE runs SET self_deploy_parked_at = ?, self_deploy_since = NULL, claim_token = NULL WHERE id = ?')
      .run(this.host.now().toISOString(), row.id);
    await this.notifyParked(row);
  }

  private async keepClaim(row: AwaitingRow): Promise<void> {
    if (row.claim_token === null) return;
    if ((await this.host.renewClaim(row)) === 'lost') await this.finishRow(row, { kind: 'lost_claim' });
  }

  private async finishRow(row: AwaitingRow, decision: AwaitingDecision, kegTells = false): Promise<void> {
    const end = await this.host.finish(row, decision);
    if (end === 'unread' || row.self_deploy_parked_at === null) return;
    const resolution = resolutionOf(decision);
    const edited = await this.editParkNotice(row, resolution);
    if (kegTells || (edited && !offersRetry(resolution))) return;
    await this.noticeOnce(row, async () => resolutionNotice(await this.aboutTicket(row, false), row.self_deploy_id, resolution));
  }

  private async editParkNotice(row: AwaitingRow, resolution: SelfDeployResolution): Promise<boolean> {
    if (this.host.editNotice === undefined) return false;
    try {
      const about = await this.aboutTicket(row, false);
      const results = await this.host.editNotice(parkNoticeRef(row.self_deploy_id), (sent) => resolvedParkText(sent, about, resolution));
      return results.includes('edited');
    } catch (error) {
      this.host.logError(row, 'self_deploy_notice', `could not edit the approval notice: ${errorMessage(error)}`);
      return false;
    }
  }

  private async notifyParked(row: AwaitingRow): Promise<void> {
    await this.noticeOnce(row, async () => parkNotice({ ...(await this.aboutTicket(row, true)), selfDeployId: row.self_deploy_id, diff: diffOf(row) }));
  }

  private async aboutTicket(row: AwaitingRow, alwaysTitle: boolean): Promise<TicketAbout> {
    const summary = ticketSummary(this.host.db, row.ticket, row.id);
    const title = alwaysTitle || summary === undefined ? await this.titleOf(row) : undefined;
    return { ticket: row.ticket, summary, title, codePrefixes: this.host.codePrefixes ?? [] };
  }

  private async titleOf(row: AwaitingRow): Promise<string | undefined> {
    if (this.host.ticketTitle === undefined) return undefined;
    try {
      return await this.host.ticketTitle(row);
    } catch (error) {
      this.host.logError(row, 'self_deploy_notice', `could not read the ticket title: ${errorMessage(error)}`);
      return undefined;
    }
  }

  private async noticeOnce(row: AwaitingRow, build: () => Promise<Notice>): Promise<void> {
    const notify = this.host.notify;
    if (notify === undefined) return;
    let ref: string | undefined;
    try {
      const notice = await build();
      ref = notice.ref;
      if (ref === undefined || this.sending.has(ref) || noticeRecorded(this.host.db, notice.kind, ref)) return;
      this.sending.add(ref);
      await notify(notice);
    } catch (error) {
      this.host.logError(row, 'self_deploy_notice', errorMessage(error));
    } finally {
      if (ref !== undefined) this.sending.delete(ref);
    }
  }

  private update(runId: string, column: 'self_deploy_since' | 'self_deploy_unreachable_since', value: string | null): void {
    this.host.db.prepare(`UPDATE runs SET ${column} = ? WHERE id = ?`).run(value, runId);
  }
}

export function noticeRecorded(db: DatabaseSync, kind: Notice['kind'], ref: string): boolean {
  return db.prepare("SELECT 1 FROM notices WHERE kind IN (?, 'question') AND ref = ? LIMIT 1").get(kind, ref) !== undefined;
}

function diffOf(row: AwaitingRow): SelfDeployRecord['diff'] {
  if (row.self_deploy_diff === null) return undefined;
  try {
    return parseDiffStat(JSON.parse(row.self_deploy_diff));
  } catch {
    return undefined;
  }
}

function resolutionOf(decision: AwaitingDecision): SelfDeployResolution {
  if (decision.kind === 'done') return { kind: 'done' };
  if (decision.kind === 'blocked') return { kind: 'blocked', reason: decision.reason };
  return { kind: 'lost_claim' };
}

export function factsOf(row: AwaitingRow): SelfDeployFacts {
  return {
    ticket: row.ticket,
    startedAtMs: Date.parse(row.started_at),
    commitSha: row.self_deploy_commit,
    sinceMs: row.self_deploy_since === null ? undefined : Date.parse(row.self_deploy_since),
    parkedAtMs: row.self_deploy_parked_at === null ? undefined : Date.parse(row.self_deploy_parked_at),
  };
}

export interface ParkedSelfDeploy {
  ticket: string;
  selfDeployId: string;
  parkedAt: string;
}

export function parkedSelfDeploys(db: DatabaseSync): ParkedSelfDeploy[] {
  const rows = db
    .prepare('SELECT ticket, self_deploy_id, self_deploy_parked_at FROM runs WHERE status = ? AND self_deploy_id IS NOT NULL AND self_deploy_parked_at IS NOT NULL ORDER BY self_deploy_parked_at')
    .all(AWAITING_DEPLOY_STATUS);
  return rows.map((row) => ({ ticket: String(row['ticket']), selfDeployId: String(row['self_deploy_id']), parkedAt: String(row['self_deploy_parked_at']) }));
}

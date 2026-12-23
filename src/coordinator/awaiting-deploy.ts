import type { DatabaseSync } from 'node:sqlite';
import type { SelfDeployStatus } from '../selfdeploy/submit.js';
import type { Decision } from './finalize.js';
import type { EditResult, Notice } from '../messaging/notifier.js';
import { parkNotice, parkNoticeRef, resolutionNotice, resolvedParkText } from '../messaging/self-deploy-notices.js';
import type { TicketAbout } from '../messaging/self-deploy-notices.js';
import { ticketSummary } from '../store/ticket-summaries.js';
import type { SelfDeployResolution } from '../messaging/self-deploy-notices.js';
import { evaluateSelfDeploy, parseDiffStat } from './self-deploy-record.js';
import type { SelfDeployFacts, SelfDeployRecord, SelfDeployStep } from './self-deploy-record.js';
import { errorMessage } from '../errors.js';

/**
 * A bullpen run whose outcome is Keg's: its coordinator died with the container during its own deploy,
 * or ended before Keg decided (the script's 15-minute deadline, or Kevin's approval). Bullpen asks Keg
 * every interval and finishes the ticket when Keg decides.
 */
export const AWAITING_DEPLOY_STATUS = 'awaiting_deploy';
/** Keg (or the vault) unanswering this long, counted from its first failure: blocked (verification). */
export const SELF_DEPLOY_UNREACHABLE_LIMIT_MS = 60 * 60 * 1000;
/** The first check runs this soon after start(), never inside startup itself. */
const FIRST_CHECK_DELAY_MS = 0;

const AWAITING_COLUMNS = 'id, project, ticket, claim_token, worktree, started_at, keg_credential_id, '
  + 'self_deploy_id, self_deploy_commit, self_deploy_since, self_deploy_unreachable_since, self_deploy_parked_at, self_deploy_diff';

export interface AwaitingRow {
  id: string;
  project: string;
  ticket: string;
  /** NULL once the ticket was blocked for Kevin's approval (blocking releases the claim). */
  claim_token: string | null;
  worktree: string | null;
  started_at: string;
  keg_credential_id: string | null;
  self_deploy_id: string;
  self_deploy_commit: string;
  /** When the in-progress clock started; NULL after a park (the next in-progress view restarts it). */
  self_deploy_since: string | null;
  self_deploy_unreachable_since: string | null;
  self_deploy_parked_at: string | null;
  /** BULLPEN-56: the recorded diff stat as JSON; NULL when the run recorded none. */
  self_deploy_diff: string | null;
}

export type AwaitingDecision = Extract<Decision, { kind: 'done' | 'blocked' | 'lost_claim' }>;
type BlockedDecision = Extract<Decision, { kind: 'blocked' }>;

/** What the supervisor does for this lifecycle; none of these may reject. */
export interface AwaitingDeployHost {
  db: DatabaseSync;
  now: () => Date;
  intervalMs: number;
  /** Keg's view of a self-deploy, read with the minter token. Rejects when Keg or the vault cannot answer. */
  readSelfDeploy: (id: string) => Promise<SelfDeployStatus>;
  /** Writes the decision to Workbench, logs it, removes the run's dirs, ends the row and notifies run end. */
  finish: (row: AwaitingRow, decision: AwaitingDecision) => Promise<void>;
  /** Blocks the ticket for Kevin's approval; resolves true when Workbench took the write. */
  park: (row: AwaitingRow, decision: BlockedDecision) => Promise<boolean>;
  /** Renews the ticket's claim; 'lost' on a 409. */
  renewClaim: (row: AwaitingRow) => Promise<'ok' | 'lost'>;
  logError: (row: AwaitingRow | undefined, stage: string, message: string) => void;
  /** BULLPEN-56: sends a notice to Kevin (the notifier). Absent: no park or resolution notices. May reject. */
  notify?: (notice: Notice) => Promise<unknown>;
  /** BULLPEN-100: edits the sent notices with this ref in place (Notifier.editByRef). Absent: nothing is edited. */
  editNotice?: (ref: string, update: (sentText: string) => string) => Promise<readonly EditResult[]>;
  /** BULLPEN-56: the ticket's title for the park notice; undefined when it cannot be read. May reject. */
  ticketTitle?: (row: AwaitingRow) => Promise<string | undefined>;
  /** BULLPEN-80: ticket prefixes of Bullpen's projects, whose codes notices take out of a title. */
  codePrefixes?: readonly string[];
}

export class AwaitingDeploys {
  private readonly host: AwaitingDeployHost;
  private timer: NodeJS.Timeout | undefined;
  private firstCheck: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  /** Refs of notices being sent now, so a check and an apply at a run's end cannot both pass the dedupe. */
  private readonly sending = new Set<string>();

  constructor(host: AwaitingDeployHost) {
    this.host = host;
  }

  /** Moves a run row to awaiting_deploy with its record. A DB write only: no Keg call. */
  adopt(runId: string, record: SelfDeployRecord): void {
    const diff = record.diff === undefined ? null : JSON.stringify(record.diff);
    this.host.db
      .prepare('UPDATE runs SET status = ?, self_deploy_id = ?, self_deploy_commit = ?, self_deploy_since = ?, self_deploy_diff = COALESCE(?, self_deploy_diff) WHERE id = ?')
      .run(AWAITING_DEPLOY_STATUS, record.selfDeployId, record.commitSha, this.host.now().toISOString(), diff, runId);
  }

  /** Marks Keg unanswering from now (a run that ended before it could read Keg). */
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

  /** Starts the checks (the first right away, then every interval) when any row awaits. Idempotent. */
  start(): void {
    if (this.timer !== undefined || this.rows().length === 0) return;
    this.firstCheck = setTimeout(() => void this.recheck(), FIRST_CHECK_DELAY_MS);
    this.firstCheck.unref();
    this.timer = setInterval(() => void this.recheck(), this.host.intervalMs);
    this.timer.unref();
  }

  /** Clears the timers and waits for a check in flight, so nothing touches the DB after shutdown. */
  async stop(): Promise<void> {
    this.clearTimers();
    await this.inFlight;
  }

  /** One pass over every awaiting row. Never rejects; overlapping calls share the pass in flight. */
  recheck(): Promise<void> {
    if (this.inFlight !== undefined) return this.inFlight;
    this.inFlight = this.checkAll().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  /** Applies a step decided outside a check (at a live run's end). */
  async apply(row: AwaitingRow, step: SelfDeployStep): Promise<void> {
    if (step.kind === 'finish') {
      await this.finishRow(row, step.decision);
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

  /** A failed pass is logged; if even logging fails (the DB is gone), it is dropped: a check never rejects. */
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
    await this.apply(row, evaluateSelfDeploy(view, factsOf(row), this.host.now().getTime()));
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

  /**
   * Blocks the ticket for Kevin; Workbench releases the claim with it, so the row keeps no token, and
   * the in-progress clock stops until Keg moves on. A failed block keeps the claim alive for a retry.
   */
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

  /**
   * Finishes the row; a self-deploy that was parked for Kevin then shows how it ended in its park notice, and gets a
   * separate resolution line only when that notice could not be edited (BULLPEN-56, LEON-NOTICE).
   */
  private async finishRow(row: AwaitingRow, decision: AwaitingDecision): Promise<void> {
    await this.host.finish(row, decision);
    if (row.self_deploy_parked_at === null) return;
    const resolution = resolutionOf(decision);
    if (await this.editParkNotice(row, resolution)) return;
    await this.noticeOnce(row, async () => resolutionNotice(await this.aboutTicket(row, false), row.self_deploy_id, resolution));
  }

  /** BULLPEN-100: the park notice no longer asks for an OK once the self-deploy resolved; it shows how it ended. True when edited. */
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

  /** BULLPEN-56: the one-tap notice for Kevin, sent right after the ticket was parked for his approval. */
  private async notifyParked(row: AwaitingRow): Promise<void> {
    await this.noticeOnce(row, async () => parkNotice({ ...(await this.aboutTicket(row, true)), selfDeployId: row.self_deploy_id, diff: diffOf(row) }));
  }

  /**
   * BULLPEN-80: the plain what-and-why this row's own run wrote, and Workbench's title: always for the approval
   * request (the run cannot edit it), else only when the run wrote no summary.
   */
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

  /**
   * Sends the notice unless one of its kind with its ref (the self-deploy id) was ever recorded: sent, queued for Telegram,
   * or held. A failed send is logged, never rethrown: the notice is a courtesy, the lifecycle goes on.
   */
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

/** Whether this notice (kind and ref) was ever recorded, at any time: the self-deploy id makes the ref unique. Uses the notices (kind, ref) index. */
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

/** A self-deploy whose ticket is blocked waiting for Kevin's keg-stamper tap. */
export interface ParkedSelfDeploy {
  ticket: string;
  selfDeployId: string;
  parkedAt: string;
}

/** The parked self-deploys, oldest first: for the morning brief. */
export function parkedSelfDeploys(db: DatabaseSync): ParkedSelfDeploy[] {
  const rows = db
    .prepare('SELECT ticket, self_deploy_id, self_deploy_parked_at FROM runs WHERE status = ? AND self_deploy_id IS NOT NULL AND self_deploy_parked_at IS NOT NULL ORDER BY self_deploy_parked_at')
    .all(AWAITING_DEPLOY_STATUS);
  return rows.map((row) => ({ ticket: String(row['ticket']), selfDeployId: String(row['self_deploy_id']), parkedAt: String(row['self_deploy_parked_at']) }));
}

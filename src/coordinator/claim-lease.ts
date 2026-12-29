import type { DatabaseSync } from 'node:sqlite';
import { sleep, sleepUnlessAborted } from '../async.js';
import { isWorkbenchUnreachable, STATUS_UNREACHABLE, WorkbenchError } from '../clients/workbench.js';
import type { WorkbenchClient, WorkbenchTicket } from '../clients/workbench.js';
import { errorMessage } from '../errors.js';
import { readResult } from '../read-result.js';
import { AWAITING_DEPLOY_STATUS } from '../store/runs.js';

const FIRST_LEASE_SECONDS = 120;
const FIRST_RENEW_TRIES = 3;
const FIRST_RENEW_RETRY_MS = 20_000;
const RECOVERY_READ_TRIES = 3;
const CLAIM_RECOVERY_WAIT_MS = (FIRST_LEASE_SECONDS + 5) * 1000;
const CLAIM_RECOVERY_REASON =
  "Bullpen's claim reached Workbench but its answer was lost (a timeout), so Bullpen had no token for its own claim; taking it back now that the first lease has ended";
const HTTP_CONFLICT = 409;

type LostClaimState = 'ours' | 'other' | 'none' | 'unread';
export type ClaimConfirmation = 'held' | 'lost' | 'unconfirmed';

export interface ClaimLeaseOptions {
  db: DatabaseSync;
  wb: Pick<WorkbenchClient, 'claim' | 'getTicketState' | 'heartbeat'>;
  runId: string;
  ticketId: string;
  agent: string;
  recoveryWaitMs: number | undefined;
  renewRetryMs: number | undefined;
  isEnding: () => boolean;
  onLost: () => void;
  record: (kind: 'warn' | 'error', message: string) => void;
}

function isLeaseLost(error: unknown): boolean {
  return error instanceof WorkbenchError && error.status === HTTP_CONFLICT;
}

function lostClaimError(state: LostClaimState, error: unknown, ticketId: string): unknown {
  if (state === 'other') return new WorkbenchError(`ticket ${ticketId} is claimed by another agent after a lost claim answer`, HTTP_CONFLICT);
  if (state === 'unread') return new WorkbenchError(`${errorMessage(error)}; could not read whether the claim landed`, STATUS_UNREACHABLE, 'unavailable', { cause: error });
  return error;
}

export async function renewStoredClaim(heartbeat: () => Promise<void>, onError: (message: string) => void): Promise<'ok' | 'lost'> {
  try {
    await heartbeat();
    return 'ok';
  } catch (error) {
    if (isLeaseLost(error)) return 'lost';
    onError(`heartbeat failed: ${errorMessage(error)}`);
    return 'ok';
  }
}

async function renewUntilStopped(intervalMs: number, renewOnce: () => Promise<'ok' | 'lost'>, signal: AbortSignal): Promise<void> {
  while (!signal.aborted && (await renewOnce()) === 'ok') await sleepUnlessAborted(intervalMs, signal);
}

export async function renewWhile<T>(intervalMs: number, renewOnce: () => Promise<'ok' | 'lost'>, work: () => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const renewing = renewUntilStopped(intervalMs, renewOnce, stop.signal);
  try {
    return await work();
  } finally {
    stop.abort();
    await renewing;
  }
}

export class ClaimLease {
  private claimToken = '';
  private lost = false;
  private renewal: Promise<void> | undefined;
  private readonly recoveryWait = new AbortController();

  constructor(private readonly options: ClaimLeaseOptions) {}

  get token(): string {
    return this.claimToken;
  }

  abandonRecovery(): void {
    this.recoveryWait.abort();
  }

  async acquire(): Promise<WorkbenchTicket | undefined> {
    const claimed = await this.claimOrRecover();
    if (claimed === undefined) return undefined;
    this.claimToken = claimed.claimToken;
    return claimed.ticket;
  }

  renewFirst(): void {
    const renew = async (): Promise<void> => {
      for (let attempt = 1; attempt <= FIRST_RENEW_TRIES; attempt += 1) {
        if ((await this.sendHeartbeat()) || this.options.isEnding()) return;
        if (attempt < FIRST_RENEW_TRIES) await sleep(this.options.renewRetryMs ?? FIRST_RENEW_RETRY_MS);
      }
    };
    this.renewal = renew().finally(() => {
      this.renewal = undefined;
    });
  }

  renew(): void {
    if (this.renewal !== undefined || this.options.isEnding()) return;
    void this.startRenewal();
  }

  async confirm(): Promise<ClaimConfirmation> {
    for (let attempt = 1; attempt <= FIRST_RENEW_TRIES; attempt += 1) {
      await this.renewal;
      if (this.lost) return 'lost';
      if (await this.startRenewal()) return 'held';
      if (attempt < FIRST_RENEW_TRIES && !this.lost) await sleep(this.options.renewRetryMs ?? FIRST_RENEW_RETRY_MS);
    }
    return this.lost ? 'lost' : 'unconfirmed';
  }

  async settledLost(): Promise<boolean> {
    await this.renewal;
    return this.lost;
  }

  private startRenewal(): Promise<boolean> {
    const beat = this.sendHeartbeat();
    this.renewal = beat.then(() => undefined).finally(() => {
      this.renewal = undefined;
    });
    return beat;
  }

  private async sendHeartbeat(): Promise<boolean> {
    try {
      await this.options.wb.heartbeat(this.options.ticketId, this.claimToken);
      return true;
    } catch (error) {
      if (isLeaseLost(error)) {
        this.lost = true;
        this.options.onLost();
        return false;
      }
      this.options.record('error', `heartbeat failed: ${errorMessage(error)}`);
      return false;
    }
  }

  private async claimOrRecover(): Promise<{ claimToken: string; ticket: WorkbenchTicket } | undefined> {
    const { wb, ticketId } = this.options;
    try {
      return await wb.claim(ticketId, FIRST_LEASE_SECONDS);
    } catch (error) {
      if (!isWorkbenchUnreachable(error)) throw error;
      const first = await this.lostClaimState();
      if (first === 'other' || first === 'none') throw lostClaimError(first, error, ticketId);
      const waitMs = this.options.recoveryWaitMs ?? CLAIM_RECOVERY_WAIT_MS;
      const waitSeconds = Math.round(waitMs / 1000);
      this.options.record('warn', first === 'ours'
        ? `claim answer lost but the claim is ours: taking it back in ${waitSeconds} s`
        : `claim answer lost and the ticket could not be read, so the claim may be ours: reading it again in ${waitSeconds} s`);
      await sleepUnlessAborted(waitMs, this.recoveryWait.signal);
      const second = await this.settledClaimState();
      if (this.recoveryWait.signal.aborted) {
        this.options.record('warn', 'shutting down before the lost claim could be taken back: the ticket may keep a claim Bullpen has no token for');
        return undefined;
      }
      if (second !== 'ours') throw lostClaimError(second, error, ticketId);
      return wb.claim(ticketId, FIRST_LEASE_SECONDS, CLAIM_RECOVERY_REASON);
    }
  }

  private async settledClaimState(): Promise<LostClaimState> {
    for (let attempt = 1; ; attempt += 1) {
      if (this.recoveryWait.signal.aborted) return 'unread';
      const state = await this.lostClaimState();
      if (state !== 'unread' || attempt >= RECOVERY_READ_TRIES) return state;
      await sleepUnlessAborted(this.options.renewRetryMs ?? FIRST_RENEW_RETRY_MS, this.recoveryWait.signal);
    }
  }

  private async lostClaimState(): Promise<LostClaimState> {
    const result = await readResult(() => this.options.wb.getTicketState(this.options.ticketId));
    if (!result.read) {
      this.options.record('warn', `could not read who holds the claim: ${errorMessage(result.error)}`);
      return 'unread';
    }
    const state = result.value;
    if (state.ticket.status !== 'in_progress') return 'none';
    if (state.claimOwner !== this.options.agent) return state.claimActive === true ? 'other' : 'none';
    const held = this.options.db
      .prepare("SELECT 1 FROM runs WHERE ticket = ? AND id != ? AND status IN ('running', ?) AND claim_token IS NOT NULL AND claim_token != ''")
      .get(this.options.ticketId, this.options.runId, AWAITING_DEPLOY_STATUS);
    return held === undefined ? 'ours' : 'none';
  }
}

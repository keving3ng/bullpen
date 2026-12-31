import { sleep } from '../../async.js';
import { errorMessage } from '../../errors.js';
import { tryWithLimit } from '../../retry-limit.js';
import type { RetryLimit, RetryStore } from '../../retry-limit.js';
import { CONTRACT_VERSION, RefusedError } from './contract.js';
import type { Ack, AgentRecord, SendBatch } from './contract.js';
import type { Spool } from './spool.js';

const MAX_BATCH_BYTES = 512 * 1024;
const FIRST_RETRY_MS = 200;
const MAX_RETRY_MS = 5_000;
const DELIVERY_LIMIT: RetryLimit = { tries: 10_000, within: 12 * 60 * 60 * 1000, atLeast: 30 };

export interface DeliveryOptions {
  spool: Spool;
  runId: string;
  send: SendBatch;
  retries: RetryStore;
  log: (message: string) => void;
}

export class Delivery {
  private acked = 0;
  private retryMs = FIRST_RETRY_MS;
  private finished = false;
  private wake: (() => void) | undefined;

  constructor(private readonly options: DeliveryOptions) {}

  notify(): void {
    this.wake?.();
  }

  finish(): void {
    this.finished = true;
    this.notify();
  }

  async run(): Promise<void> {
    for (;;) {
      if (this.acked < this.options.spool.lastSeq) await this.sendNext();
      else if (this.finished) return;
      else await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  private async sendNext(): Promise<void> {
    const { spool, runId, retries, log } = this.options;
    const records = spool.readAfter(this.acked, MAX_BATCH_BYTES);
    const sent = await tryWithLimit(retries, {
      key: `run_output:${runId}`,
      lost: `the output of run ${runId} after record ${this.acked}`,
      limit: DELIVERY_LIMIT,
      isRetryable: (cause) => !(cause instanceof RefusedError),
      run: () => this.sendRecords(records),
    });
    if (sent.kind === 'ok') {
      this.retryMs = FIRST_RETRY_MS;
      return;
    }
    if (sent.kind === 'refused') throw sent.cause;
    if (sent.kind === 'gave_up') throw new Error(`the receiver took nothing in ${sent.tries} tries: ${errorMessage(sent.cause)}`, { cause: sent.cause });
    log(`receiver unavailable, will resend: ${errorMessage(sent.cause)}`);
    await this.backOff();
  }

  private async sendRecords(records: AgentRecord[]): Promise<void> {
    const { runId, send } = this.options;
    const ack = await send({ contractVersion: CONTRACT_VERSION, runId, records });
    this.advance(ack, this.acked + records.length);
  }

  private advance(ack: Ack, lastSent: number): void {
    if (ack.contractVersion !== CONTRACT_VERSION) throw new RefusedError(`the receiver speaks contract ${ack.contractVersion}, not ${CONTRACT_VERSION}`);
    if (ack.ackedThrough > lastSent) throw new RefusedError(`the receiver already holds records this run never sent (${ack.ackedThrough})`);
    const moved = ack.ackedThrough > this.acked;
    this.acked = ack.ackedThrough;
    if (!moved) throw new Error(`the receiver still holds records only up to ${ack.ackedThrough}`);
  }

  private async backOff(): Promise<void> {
    await sleep(this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
  }
}

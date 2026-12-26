import { sleep } from '../../async.js';
import { errorMessage } from '../../errors.js';
import { CONTRACT_VERSION, RefusedError } from './contract.js';
import type { Ack, SendBatch } from './contract.js';
import type { Spool } from './spool.js';

const MAX_BATCH_BYTES = 512 * 1024;
const FIRST_RETRY_MS = 200;
const MAX_RETRY_MS = 5_000;

export interface DeliveryOptions {
  spool: Spool;
  runId: string;
  send: SendBatch;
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
    const { spool, runId, send, log } = this.options;
    const records = spool.readAfter(this.acked, MAX_BATCH_BYTES);
    try {
      const ack = await send({ contractVersion: CONTRACT_VERSION, runId, records });
      await this.advance(ack, this.acked + records.length);
    } catch (error) {
      if (error instanceof RefusedError) throw error;
      log(`receiver unavailable, will resend: ${errorMessage(error)}`);
      await this.backOff();
    }
  }

  private async advance(ack: Ack, lastSent: number): Promise<void> {
    if (ack.contractVersion !== CONTRACT_VERSION) throw new RefusedError(`the receiver speaks contract ${ack.contractVersion}, not ${CONTRACT_VERSION}`);
    if (ack.ackedThrough > lastSent) throw new RefusedError(`the receiver already holds records this run never sent (${ack.ackedThrough})`);
    const moved = ack.ackedThrough > this.acked;
    this.acked = ack.ackedThrough;
    if (!moved) return this.backOff();
    this.retryMs = FIRST_RETRY_MS;
  }

  private async backOff(): Promise<void> {
    await sleep(this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
  }
}

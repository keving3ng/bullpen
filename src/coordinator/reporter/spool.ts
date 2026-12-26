import { closeSync, openSync, readSync, writeFileSync } from 'node:fs';
import { agentRecordSchema } from './contract.js';
import type { AgentRecord, AgentRecordBody } from './contract.js';

const SPOOL_MODE = 0o600;

export class Spool {
  private readonly fd: number;
  private readonly ends: number[] = [0];

  constructor(path: string) {
    this.fd = openSync(path, 'wx+', SPOOL_MODE);
  }

  get lastSeq(): number {
    return this.ends.length - 1;
  }

  append(body: AgentRecordBody): void {
    const bytes = Buffer.from(`${JSON.stringify({ ...body, seq: this.ends.length })}\n`);
    writeFileSync(this.fd, bytes);
    this.ends.push(this.endOf(this.lastSeq) + bytes.length);
  }

  readAfter(seq: number, maxBytes: number): AgentRecord[] {
    const start = this.endOf(seq);
    let last = seq + 1;
    while (last < this.lastSeq && this.endOf(last + 1) - start <= maxBytes) last += 1;
    const text = this.readRange(start, this.endOf(last));
    return text.trimEnd().split('\n').map((line) => agentRecordSchema.parse(JSON.parse(line)));
  }

  close(): void {
    closeSync(this.fd);
  }

  private endOf(seq: number): number {
    const end = this.ends[seq];
    if (end === undefined) throw new Error(`the spool holds no record ${seq}`);
    return end;
  }

  private readRange(start: number, end: number): string {
    const bytes = Buffer.alloc(end - start);
    let filled = 0;
    while (filled < bytes.length) {
      const read = readSync(this.fd, bytes, filled, bytes.length - filled, start + filled);
      if (read === 0) throw new Error('the spool is shorter than what was written to it');
      filled += read;
    }
    return bytes.toString('utf8');
  }
}

import { z } from 'zod';

export const CONTRACT_VERSION = 1;

const seq = z.number().int().positive();

const lineRecord = z.object({ seq, kind: z.literal('line'), text: z.string() });

const exitRecord = z.object({
  seq,
  kind: z.literal('exit'),
  code: z.number().int(),
  spawnError: z.string().optional(),
  stdoutError: z.string().optional(),
  stderrError: z.string().optional(),
  stderrTail: z.string(),
});

export const agentRecordSchema = z.discriminatedUnion('kind', [lineRecord, exitRecord]);

export const batchSchema = z.object({
  contractVersion: z.number().int(),
  runId: z.string().min(1),
  records: z.array(agentRecordSchema).min(1),
});

export const ackSchema = z.object({
  contractVersion: z.number().int(),
  ackedThrough: z.number().int().nonnegative(),
});

export type AgentRecord = z.infer<typeof agentRecordSchema>;
export type AgentRecordBody = AgentRecord extends infer R ? (R extends AgentRecord ? Omit<R, 'seq'> : never) : never;
export type Batch = z.infer<typeof batchSchema>;
export type Ack = z.infer<typeof ackSchema>;
export type SendBatch = (batch: Batch) => Promise<Ack>;

export class RefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefusedError';
  }
}

export interface Accepted {
  accepted: AgentRecord[];
  ackedThrough: number;
}

export function acceptRecords(ackedThrough: number, records: readonly AgentRecord[]): Accepted {
  const accepted: AgentRecord[] = [];
  let through = ackedThrough;
  for (const record of records) {
    if (record.seq !== through + 1) continue;
    accepted.push(record);
    through = record.seq;
  }
  return { accepted, ackedThrough: through };
}

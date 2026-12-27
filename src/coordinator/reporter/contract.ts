import { z } from 'zod';
import { filesSchema, urlCredentials, workspaceSchema } from './files.js';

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
  files: filesSchema.optional(),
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

const MIN_JOB_SECRET_CHARS = 8;

const spawnable = z.string().refine((value) => !value.includes('\0'), 'holds a null byte');

export const jobSchema = z.object({
  command: spawnable.min(1),
  args: z.array(spawnable),
  prompt: z.string(),
  env: z.record(z.string(), spawnable),
  secretEnv: z.record(z.string(), spawnable.min(MIN_JOB_SECRET_CHARS)),
  workspace: workspaceSchema.optional(),
});

export const startSchema = z.object({
  contractVersion: z.number().int(),
  runToken: z.string().min(1),
  job: jobSchema,
});

export type Job = z.infer<typeof jobSchema>;
export type Start = z.infer<typeof startSchema>;
export type SendStart = () => Promise<Start>;

export function jobSecretForms(job: Job): string[] {
  const secrets = Object.values(job.secretEnv).flatMap((value) => [value, ...value.split(/\r?\n/)]);
  return [...secrets, ...urlCredentials(job.workspace?.repo ?? '')];
}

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

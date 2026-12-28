import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  assignAgentRun,
  findAgentRun,
  findClaimableAgentRun,
  insertAgentRun,
  listAgentRecordJson,
  listUnexitedStartedRunIds,
  recordAgentRunLost,
  recordSilentAgentRunsLost,
  recordUnstartedAgentRunsLost,
  requestAgentRunStop,
  saveAgentRecords,
  saveAgentRunImage,
  saveAgentRunTarget,
  agentRunTakesCommits,
  saveAgentRunTakesCommits,
  startAgentRun,
} from '../../store/agent-runs.js';
import type { AgentRunRow } from '../../store/agent-runs.js';
import { appendEvent } from '../../store/events.js';
import type { Redactor } from '../../store/redact.js';
import { errorMessage } from '../../errors.js';
import { inTransaction } from '../../store/transaction.js';
import { MAX_STDERR_CHARS } from '../attempt.js';
import { acceptRecords, agentRecordSchema, batchSchema, CONTRACT_VERSION, jobSchema, jobSecretForms } from './contract.js';
import type { AgentRecord, Job } from './contract.js';
import { redactFiles } from './files.js';
import { BECKWITH, BECKWITH_SILENT_MS, BECKWITH_SILENT_REASON, confineFiles, confineJob, JONAS, targetOfLauncher } from './launchers.js';

const MAX_CONTROL_BYTES = 64 * 1024;
const MAX_RECORDS_BYTES = 32 * 1024 * 1024;
const RUN_TOKEN_BYTES = 32;
const RUN_TOKEN_CHARS = Math.ceil((RUN_TOKEN_BYTES * 4) / 3);
const RUN_TOKEN_ALPHABET_RUNS = /[A-Za-z0-9_-]+/g;
const BEARER_PREFIX = 'Bearer ';
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_TOO_LARGE = 413;
const HTTP_UPGRADE_REQUIRED = 426;
const HTTP_UNAVAILABLE = 503;
const CLAIM_PATH = '/agent/claim';
const RUN_ID = '[A-Za-z0-9][A-Za-z0-9_-]{0,63}';
const RUN_PATH = new RegExp(`^/agent/runs/(?<runId>${RUN_ID})(?<action>/lost|/records|/start)?$`);
export const LOST_IN_RESTART = 'Bullpen restarted before the run started, and the job was held only in memory';
const STOPPED_BEFORE_START = 'stopped before the run started';
const GONE_BEFORE_EXIT = 'the container is gone and it never reported its exit';

const runIdSchema = z.string().regex(new RegExp(`^${RUN_ID}$`));
const imageDigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const versionSchema = z.object({ contractVersion: z.number().int() });
const claimSchema = z.object({ launcherId: z.string().min(1), activeRunIds: z.array(z.string()), releasedImage: imageDigestSchema.optional() });
const lostSchema = z.object({ reason: z.string() });

export type AgentRunState = 'running' | 'confirmed' | 'stop';

export interface AgentRun {
  runId: string;
  imageDigest: string;
  launcherId: string | undefined;
  state: AgentRunState;
  started: boolean;
  ackedThrough: number;
  lostReason: string | undefined;
  records: AgentRecord[];
}

export interface AgentIntakeDeps {
  db: DatabaseSync;
  redactor: Redactor;
  launcherTokens: ReadonlyMap<string, string>;
  now: () => Date;
  releasedCommit?: (() => Promise<string | undefined>) | undefined;
}

export interface AgentIntake {
  handle(request: IncomingMessage, response: ServerResponse): void;
  queueRun(runId: string, imageDigest: string | undefined, job: Job, target?: string, takesCommits?: boolean): void;
  readyPollAt(launcherId: string): number | undefined;
  stopRun(runId: string): void;
  readRun(runId: string, afterSeq?: number): AgentRun | undefined;
}

class Refusal extends Error {
  constructor(readonly status: number) {
    super(`refused with status ${status}`);
    this.name = 'Refusal';
  }
}

interface Context {
  db: DatabaseSync;
  redactor: Redactor;
  launcherHashes: ReadonlyArray<readonly [string, string]>;
  now: () => Date;
  releasedCommit: AgentIntakeDeps['releasedCommit'];
  jobs: Map<string, Job>;
  readyPolls: Map<string, number>;
  sentCommits: Set<string>;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function sameHash(left: string, right: string): boolean {
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

function bearerToken(request: IncomingMessage): string {
  const header = request.headers.authorization;
  if (header === undefined || !header.startsWith(BEARER_PREFIX)) throw new Refusal(HTTP_UNAUTHORIZED);
  return header.slice(BEARER_PREFIX.length);
}

function authenticateLauncher(context: Context, request: IncomingMessage): string {
  const presented = hashToken(bearerToken(request));
  const match = context.launcherHashes.find(([, hash]) => sameHash(hash, presented));
  if (match === undefined) throw new Refusal(HTTP_UNAUTHORIZED);
  return match[0];
}

function authenticateAgent(context: Context, request: IncomingMessage, runId: string, hashOf: (run: AgentRunRow) => string | undefined): AgentRunRow {
  const presented = hashToken(bearerToken(request));
  const run = findAgentRun(context.db, runId);
  if (run === undefined) throw new Refusal(HTTP_NOT_FOUND);
  const expected = hashOf(run);
  if (expected === undefined || !sameHash(expected, presented)) throw new Refusal(HTTP_UNAUTHORIZED);
  return run;
}

const containerHash = (run: AgentRunRow): string | undefined => run.containerTokenHash;
const runHash = (run: AgentRunRow): string | undefined => run.tokenHash;

function ownedRun(context: Context, launcherId: string, runId: string): AgentRunRow {
  const run = findAgentRun(context.db, runId);
  if (run?.launcherId !== launcherId) throw new Refusal(HTTP_NOT_FOUND);
  return run;
}

async function readLimited(request: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= maxBytes) chunks.push(chunk);
    else chunks.length = 0;
  }
  if (size > maxBytes) throw new Refusal(HTTP_TOO_LARGE);
  return Buffer.concat(chunks).toString('utf8');
}

function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new Refusal(HTTP_BAD_REQUEST);
  return parsed.data;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Refusal(HTTP_BAD_REQUEST);
    throw error;
  }
}

async function readContractBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const body = parseJson(await readLimited(request, maxBytes));
  if (parseBody(versionSchema, body).contractVersion !== CONTRACT_VERSION) throw new Refusal(HTTP_UPGRADE_REQUIRED);
  return body;
}

function stateOf(run: AgentRunRow): AgentRunState {
  if (run.exited || run.lostReason !== undefined) return 'confirmed';
  if (run.stopRequested) return 'stop';
  return 'running';
}

function loseSilentRuns(context: Context): void {
  recordSilentAgentRunsLost(context.db, BECKWITH, new Date(context.now().getTime() - BECKWITH_SILENT_MS), BECKWITH_SILENT_REASON);
}

async function claim(context: Context, request: IncomingMessage): Promise<object> {
  const launcherId = authenticateLauncher(context, request);
  const body = parseBody(claimSchema, await readContractBody(request, MAX_CONTROL_BYTES));
  if (body.launcherId !== launcherId) throw new Refusal(HTTP_UNAUTHORIZED);
  if (body.releasedImage !== undefined) context.readyPolls.set(launcherId, context.now().getTime());
  const commit = launcherId === JONAS ? undefined : await context.releasedCommit?.();
  const released = commit === undefined ? {} : { releasedCommit: commit };
  const containerToken = newToken();
  const run = inTransaction(context.db, () => {
    loseSilentRuns(context);
    loseVanishedRuns(context.db, launcherId, body.activeRunIds);
    const found = findClaimableAgentRun(context.db, { launcherId, target: targetOfLauncher(launcherId) }, body.activeRunIds);
    const imageDigest = body.releasedImage ?? found?.imageDigest;
    if (found === undefined || !imageDigest) return undefined;
    assignAgentRun(context.db, found.id, launcherId, hashToken(containerToken));
    saveAgentRunImage(context.db, found.id, imageDigest);
    return { id: found.id, imageDigest };
  });
  if (run === undefined) return { ...released, run: null };
  context.redactor.register(containerToken);
  return { ...released, run: { runId: run.id, runToken: containerToken, imageDigest: run.imageDigest } };
}

function newToken(): string {
  return randomBytes(RUN_TOKEN_BYTES).toString('base64url');
}

function loseVanishedRuns(db: DatabaseSync, launcherId: string, activeRunIds: readonly string[]): void {
  for (const runId of listUnexitedStartedRunIds(db, launcherId)) {
    if (!activeRunIds.includes(runId)) recordAgentRunLost(db, runId, GONE_BEFORE_EXIT);
  }
}

async function start(context: Context, request: IncomingMessage, runId: string): Promise<object> {
  authenticateAgent(context, request, runId, containerHash);
  await readContractBody(request, MAX_CONTROL_BYTES);
  const runToken = newToken();
  const job = inTransaction(context.db, () => {
    const run = authenticateAgent(context, request, runId, containerHash);
    const held = context.jobs.get(runId);
    if (held === undefined || run.tokenHash !== undefined || run.lostReason !== undefined) throw new Refusal(HTTP_UNAUTHORIZED);
    startAgentRun(context.db, runId, hashToken(runToken));
    return held;
  });
  context.jobs.delete(runId);
  context.redactor.register(runToken);
  return { runToken, job };
}

function tokenSizedSlices(text: string): string[] {
  return [...text.matchAll(RUN_TOKEN_ALPHABET_RUNS)].flatMap(([word]) =>
    Array.from({ length: Math.max(0, word.length - RUN_TOKEN_CHARS + 1) }, (_, start) => word.slice(start, start + RUN_TOKEN_CHARS)),
  );
}

function registerRunToken(redactor: Redactor, text: string, tokenHash: string): void {
  const token = tokenSizedSlices(text).find((slice) => sameHash(hashToken(slice), tokenHash));
  if (token !== undefined) redactor.register(token);
}

async function lost(context: Context, request: IncomingMessage, runId: string): Promise<object> {
  const launcherId = authenticateLauncher(context, request);
  const { containerTokenHash, tokenHash } = ownedRun(context, launcherId, runId);
  const body = parseBody(lostSchema, await readContractBody(request, MAX_CONTROL_BYTES));
  for (const hash of [containerTokenHash, tokenHash]) {
    if (hash !== undefined) registerRunToken(context.redactor, body.reason, hash);
  }
  recordAgentRunLost(context.db, runId, context.redactor.redact(body.reason));
  context.jobs.delete(runId);
  return {};
}

function confineRecord(context: Context, run: AgentRunRow, record: AgentRecord): AgentRecord {
  if (run.target !== BECKWITH || record.kind !== 'exit' || record.files === undefined) return record;
  return { ...record, files: confineFiles(record.files, { sentCommits: context.sentCommits.has(run.id), takesCommits: agentRunTakesCommits(context.db, run.id) }) };
}

function redactRecord(redactor: Redactor, record: AgentRecord): AgentRecord {
  const clean = (text: string): string => redactor.redact(text);
  if (record.kind === 'line') return { ...record, text: clean(record.text) };
  const truncated = record.stderrTail.length >= MAX_STDERR_CHARS;
  const stderrTail = truncated ? redactor.redactTruncatedTail(record.stderrTail) : clean(record.stderrTail);
  const redacted = { ...record, stderrTail };
  for (const field of ['spawnError', 'stdoutError', 'stderrError'] as const) {
    const value = record[field];
    if (value !== undefined) redacted[field] = clean(value);
  }
  if (record.files !== undefined) redacted.files = redactFiles(clean, record.files);
  return redacted;
}

async function records(context: Context, request: IncomingMessage, runId: string): Promise<object> {
  authenticateAgent(context, request, runId, runHash);
  context.redactor.register(bearerToken(request));
  const batch = parseBody(batchSchema, await readContractBody(request, MAX_RECORDS_BYTES));
  if (batch.runId !== runId) throw new Refusal(HTTP_BAD_REQUEST);
  const ackedThrough = inTransaction(context.db, () => {
    const run = authenticateAgent(context, request, runId, runHash);
    const result = acceptRecords(run.ackedThrough, batch.records);
    const stored = result.accepted.map((record) => ({ seq: record.seq, json: JSON.stringify(redactRecord(context.redactor, confineRecord(context, run, record))) }));
    const exited = result.accepted.some((record) => record.kind === 'exit');
    saveAgentRecords(context.db, runId, { records: stored, ackedThrough: result.ackedThrough, exited, receivedAt: context.now() });
    return result.ackedThrough;
  });
  return { ackedThrough };
}

async function route(context: Context, request: IncomingMessage): Promise<object> {
  const path = request.url ?? '';
  if (request.method === 'POST' && path === CLAIM_PATH) return claim(context, request);
  const { runId, action } = RUN_PATH.exec(path)?.groups ?? {};
  if (runId === undefined) throw new Refusal(HTTP_NOT_FOUND);
  if (request.method === 'GET' && action === undefined) {
    return { state: stateOf(ownedRun(context, authenticateLauncher(context, request), runId)) };
  }
  if (request.method === 'POST' && action === '/start') return start(context, request, runId);
  if (request.method === 'POST' && action === '/lost') return lost(context, request, runId);
  if (request.method === 'POST' && action === '/records') return records(context, request, runId);
  throw new Refusal(HTTP_NOT_FOUND);
}

function send(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

function logFailure(context: Context, error: unknown): void {
  const message = context.redactor.redact(errorMessage(error));
  try {
    appendEvent(context.db, context.redactor, { actor: 'bullpen', kind: 'error', payload: { stage: 'agent_intake', message } });
  } catch (writeError) {
    console.error(`bullpen: agent intake failed: ${message} (event not written: ${context.redactor.redact(errorMessage(writeError))})`);
  }
}

async function serve(context: Context, request: IncomingMessage, response: ServerResponse): Promise<void> {
  try {
    send(response, HTTP_OK, { contractVersion: CONTRACT_VERSION, ...(await route(context, request)) });
  } catch (error) {
    request.resume();
    if (error instanceof Refusal) return send(response, error.status, { contractVersion: CONTRACT_VERSION });
    logFailure(context, error);
    send(response, HTTP_UNAVAILABLE, { contractVersion: CONTRACT_VERSION });
  }
}

function readRun(context: Context, runId: string, afterSeq: number): AgentRun | undefined {
  loseSilentRuns(context);
  const run = findAgentRun(context.db, runId);
  if (run === undefined) return undefined;
  const { imageDigest, launcherId, ackedThrough, lostReason } = run;
  const saved = listAgentRecordJson(context.db, runId, afterSeq).map((json) => agentRecordSchema.parse(JSON.parse(json)));
  return { runId, imageDigest, launcherId, state: stateOf(run), started: run.tokenHash !== undefined, ackedThrough, lostReason, records: saved };
}

interface Queued {
  runId: string;
  imageDigest: string | undefined;
  job: Job;
  target: string | undefined;
  takesCommits: boolean;
}

function queueRun(context: Context, { runId, imageDigest, job, target, takesCommits }: Queued): void {
  const parsed = jobSchema.parse(job);
  const held = target === BECKWITH ? confineJob(parsed) : parsed;
  for (const secret of jobSecretForms(held)) context.redactor.register(secret);
  insertAgentRun(context.db, runIdSchema.parse(runId), imageDigest === undefined ? '' : imageDigestSchema.parse(imageDigest), context.now());
  if (target !== undefined) saveAgentRunTarget(context.db, runId, target);
  context.jobs.set(runId, held);
  if (takesCommits) saveAgentRunTakesCommits(context.db, runId);
  if (held.workspace?.bundle !== undefined) context.sentCommits.add(runId);
}

function stopRun(context: Context, runId: string): void {
  requestAgentRunStop(context.db, runId);
  if (findAgentRun(context.db, runId)?.tokenHash !== undefined) return;
  recordAgentRunLost(context.db, runId, STOPPED_BEFORE_START);
  context.jobs.delete(runId);
}

export function createAgentIntake(deps: AgentIntakeDeps): AgentIntake {
  for (const token of deps.launcherTokens.values()) deps.redactor.register(token);
  const context: Context = {
    db: deps.db,
    redactor: deps.redactor,
    launcherHashes: [...deps.launcherTokens].map(([id, token]) => [id, hashToken(token)] as const),
    now: deps.now,
    releasedCommit: deps.releasedCommit,
    jobs: new Map(),
    readyPolls: new Map(),
    sentCommits: new Set(),
  };
  recordUnstartedAgentRunsLost(context.db, LOST_IN_RESTART);
  return {
    handle: (request, response) => void serve(context, request, response),
    queueRun: (runId, imageDigest, job, target, takesCommits = false) => queueRun(context, { runId, imageDigest, job, target, takesCommits }),
    readyPollAt: (launcherId) => context.readyPolls.get(launcherId),
    stopRun: (runId) => stopRun(context, runId),
    readRun: (runId, afterSeq = 0) => readRun(context, runId, afterSeq),
  };
}

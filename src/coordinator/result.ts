import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { z } from 'zod';
import { ProposalRequest } from './repo-proposal.js';
import { isRecord } from '../errors.js';
import { DeployFailure } from './config-change.js';
import { RUN_RESULT_STATUSES } from '../workbench-contract.js';

export const BLOCKER_CAUSES = ['user_input', 'verification', 'dependency', 'release'] as const;
export const MAX_USER_ACTION_CHARS = 2000;
export type BlockerCause = typeof BLOCKER_CAUSES[number];

export const MAX_WAITING_FIELD_CHARS = 1000;
export const ResultsWait = z.object({
  check_after: z.iso.datetime({ offset: true }),
  metric: z.string().min(1).max(MAX_WAITING_FIELD_CHARS),
  closes_when: z.string().max(MAX_WAITING_FIELD_CHARS).optional(),
});
export type ResultsWait = z.infer<typeof ResultsWait>;

export const MAX_RETRO_FIELD_CHARS = 300;
export const Retro = z.object({
  slowed_by: z.string().max(MAX_RETRO_FIELD_CHARS).optional(),
  wrong_or_missing: z.string().max(MAX_RETRO_FIELD_CHARS).optional(),
  repeated_correction: z.string().max(MAX_RETRO_FIELD_CHARS).optional(),
});
export type Retro = z.infer<typeof Retro>;

export const Choice = z.object({
  question: z.string().min(1).max(300),
  options: z.array(z.string().min(1).max(40)).min(2).max(4),
  images: z.array(z.string().min(1).max(300)).min(2).max(10),
});
export type Choice = z.infer<typeof Choice>;

const HandoffItem = z.string().min(1).max(500);
export const HandoffNote = z.object({
  why: z.string().min(1).max(500),
  done: z.array(HandoffItem).max(8).optional(),
  constraints: z.array(HandoffItem).max(8).optional(),
});
export type HandoffNote = z.infer<typeof HandoffNote>;

export const ResultPicture = z.object({ path: z.string().min(1).max(300), caption: z.string().min(1).max(120) });
export type ResultPicture = z.infer<typeof ResultPicture>;
const MAX_RESULT_PICTURES = 8;

export const CoordinatorResult = z.object({
  status: z.enum(RUN_RESULT_STATUSES),
  summary: z.string().min(1),
  evidence: z.object({
    commit: z.string(),
    release_id: z.string(),
    image: z.string(),
    job_id: z.string(),
    url: z.string(),
    health: z.string(),
  }).partial(),
  blocker_reason: z.string().optional(),
  blocker_cause: z.enum(BLOCKER_CAUSES).optional().catch(undefined),
  user_action: z.string().min(1).max(MAX_USER_ACTION_CHARS).optional().catch(undefined),
  plain: z.object({ what: z.string().min(1).max(1000), why: z.string().max(1000).optional() }).optional().catch(undefined),
  writeup: z.object({ text: z.string().min(1).max(2000), link: z.string().max(300).optional() }).optional().catch(undefined),
  proposal: ProposalRequest.optional().catch(undefined),
  choice: Choice.optional().catch(undefined),
  partly_unread: z.literal(true).optional().catch(undefined),
  waiting: ResultsWait.optional().catch(undefined),
  pictures: z.array(ResultPicture).min(1).max(MAX_RESULT_PICTURES).optional().catch(undefined),
  handoff: HandoffNote.optional().catch(undefined),
  retro: Retro.optional().catch(undefined),
  deploy_failure: DeployFailure.optional().catch(undefined),
});

export type CoordinatorResult = z.infer<typeof CoordinatorResult>;

export const MAX_RESULT_BYTES = 64 * 1024;
const READ_SAFELY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function readBoundedRegularFile(fd: number): string | undefined {
  if (!fstatSync(fd).isFile()) return undefined;
  const buffer = Buffer.alloc(MAX_RESULT_BYTES + 1);
  let total = 0;
  for (;;) {
    const read = readSync(fd, buffer, total, buffer.length - total, null);
    if (read === 0) break;
    total += read;
    if (total > MAX_RESULT_BYTES) return undefined;
  }
  return buffer.subarray(0, total).toString('utf8');
}

export function readCoordinatorJson(path: string): unknown {
  let fd: number | undefined;
  try {
    fd = openSync(path, READ_SAFELY);
    const text = readBoundedRegularFile(fd);
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function hasReleaseEvidence(result: CoordinatorResult): boolean {
  const { release_id: releaseId, health } = result.evidence;
  return releaseId !== undefined && releaseId !== '' && health !== undefined && health !== '';
}

export type ResultRead = { result: CoordinatorResult; problem?: undefined } | { result: undefined; problem: string };

function isMissing(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch {
    return true;
  }
}

function withoutBadEvidence(json: unknown): unknown {
  if (!isRecord(json) || json['status'] !== 'blocked') return json;
  const given = isRecord(json['evidence']) ? json['evidence'] : {};
  const evidence = Object.fromEntries(Object.entries(given).filter(([, value]) => typeof value === 'string'));
  return { ...json, evidence };
}

export function readResultFile(path: string): ResultRead {
  if (isMissing(path)) return { result: undefined, problem: 'no result file was written' };
  const json = readCoordinatorJson(path);
  if (json === undefined) return { result: undefined, problem: 'the result file is not readable JSON' };
  const parsed = CoordinatorResult.safeParse(withoutBadEvidence(json));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue === undefined || issue.path.length === 0 ? 'the result' : issue.path.join('.');
    return { result: undefined, problem: `the result does not match the schema (${field}: ${issue?.code ?? 'invalid'})` };
  }
  if (parsed.data.status === 'done' && !hasReleaseEvidence(parsed.data)) {
    return { result: undefined, problem: 'a done result without evidence.release_id and evidence.health' };
  }
  return { result: isPartlyUnread(json, parsed.data) ? { ...parsed.data, partly_unread: true } : parsed.data };
}

function isPartlyUnread(json: unknown, result: CoordinatorResult): boolean {
  if (!isRecord(json)) return false;
  return (['user_action', 'proposal', 'choice'] as const).some((field) => json[field] !== undefined && json[field] !== null && result[field] === undefined);
}

export function readResult(path: string): CoordinatorResult | undefined {
  return readResultFile(path).result;
}

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { z } from 'zod';
import { ProposalRequest } from './repo-proposal.js';
import { isRecord } from '../errors.js';
import { DeployFailure } from './config-change.js';

/**
 * Workbench blocker causes a coordinator may report: Kevin must act (`user_input`), the work did not verify, or
 * (BULLPEN-163) the work is merged and waits only for the next self-deploy (`dependency`, no task id).
 */
export const BLOCKER_CAUSES = ['user_input', 'verification', 'dependency'] as const;
/** BULLPEN-163: the exact numbered steps Kevin must do himself; at most this many characters. */
export const MAX_USER_ACTION_CHARS = 2000;
export type BlockerCause = typeof BLOCKER_CAUSES[number];

/** BULLPEN-130: the micro-retro a coordinator appends to its final report; every field is optional and short. */
export const MAX_RETRO_FIELD_CHARS = 300;
export const Retro = z.object({
  slowed_by: z.string().max(MAX_RETRO_FIELD_CHARS).optional(),
  wrong_or_missing: z.string().max(MAX_RETRO_FIELD_CHARS).optional(),
  repeated_correction: z.string().max(MAX_RETRO_FIELD_CHARS).optional(),
});
export type Retro = z.infer<typeof Retro>;

/** BULLPEN-122: see CoordinatorResult.choice. */
export const Choice = z.object({
  question: z.string().min(1).max(300),
  options: z.array(z.string().min(1).max(40)).min(2).max(4),
  images: z.array(z.string().min(1).max(300)).min(2).max(10),
});
export type Choice = z.infer<typeof Choice>;

/** BULLPEN-182: a picture for the ticket's result (before or after a visible change), a path in the run's worktree. */
export const ResultPicture = z.object({ path: z.string().min(1).max(300), caption: z.string().min(1).max(120) });
export type ResultPicture = z.infer<typeof ResultPicture>;
const MAX_RESULT_PICTURES = 8;

export const CoordinatorResult = z.object({
  status: z.enum(['done', 'blocked']),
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
  /** Self-deploy project only (see decisionFromResult): user_input, verification or dependency. Anything else reads as unset. */
  blocker_cause: z.enum(BLOCKER_CAUSES).optional().catch(undefined),
  /**
   * BULLPEN-163: the exact numbered steps Kevin must do himself. Self-deploy project: the blocker's resolution (owner
   * user, `user_action`); elsewhere appended to the blocker reason for Leon. A malformed one is ignored.
   */
  user_action: z.string().min(1).max(MAX_USER_ACTION_CHARS).optional().catch(undefined),
  /**
   * BULLPEN-80: the plain "what and why" Kevin reads in Bullpen's notices about the ticket (src/store/ticket-summaries.ts).
   * A missing or malformed one never invalidates the result: the notices fall back to the ticket title.
   */
  plain: z.object({ what: z.string().min(1).max(1000), why: z.string().max(1000).optional() }).optional().catch(undefined),
  /**
   * BULLPEN-125: the short note Kevin reads on the web page about a finished ticket (src/store/writeups.ts). Like
   * `plain`, a missing or malformed one never invalidates the result: Bullpen then writes one from `plain` or `summary`.
   */
  writeup: z.object({ text: z.string().min(1).max(2000), link: z.string().max(300).optional() }).optional().catch(undefined),
  /**
   * BULLPEN-85: a finished doc on main Bullpen files in Kevin's Workbench review queue (src/coordinator/repo-proposal.ts).
   * A malformed one never invalidates the result.
   */
  proposal: ProposalRequest.optional().catch(undefined),
  /**
   * BULLPEN-122: a blocked design ticket's question with screenshots (paths in the run's worktree), which Bullpen reads,
   * checks and posts to the project's Telegram topic (choice-images.ts, messaging/image-ask.ts). A malformed one is ignored.
   */
  choice: Choice.optional().catch(undefined),
  /** BULLPEN-427: set by readResultFile when steps, a proposal or a question were written but could not be read. */
  partly_unread: z.literal(true).optional().catch(undefined),
  /**
   * BULLPEN-182: a done result's before and after pictures of a visible change. Bullpen reads them like `choice`'s
   * screenshots, uploads them to Workbench and shows them in the ticket's result. A malformed list is ignored.
   */
  pictures: z.array(ResultPicture).min(1).max(MAX_RESULT_PICTURES).optional().catch(undefined),
  /** BULLPEN-130: what slowed the run and what in the harness was wrong or missing. A malformed one is ignored. */
  retro: Retro.optional().catch(undefined),
  /** BULLPEN-216: a Keg deploy that failed with a code, and Keg's change request it waits on (src/coordinator/config-change.ts). */
  deploy_failure: DeployFailure.optional().catch(undefined),
});

export type CoordinatorResult = z.infer<typeof CoordinatorResult>;

/** Upper bound on result.json; anything larger is an invalid result. */
export const MAX_RESULT_BYTES = 64 * 1024;
/**
 * Bullpen (root) reads a file in a coord-owned dir: O_NOFOLLOW so a planted symlink cannot point it at a
 * root-only file, O_NONBLOCK so a planted FIFO cannot hang it.
 */
const READ_SAFELY = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Reads at most MAX_RESULT_BYTES + 1 bytes from a regular file; undefined for anything else or anything larger. */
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

/** Reads a JSON file a coordinator wrote: bounded, no symlinks, no FIFOs; undefined for anything unreadable. */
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

/**
 * BULLPEN-418: a result file read, or why it gave no valid result, in a few fixed words (never the file's own text,
 * which is coordinator-written): it names the run's one recorded failure.
 */
export type ResultRead = { result: CoordinatorResult; problem?: undefined } | { result: undefined; problem: string };

function isMissing(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch {
    return true;
  }
}

/** The result, or the problem: missing, unreadable or not JSON, off-schema (the first field), or a `done` without release evidence. */
export function readResultFile(path: string): ResultRead {
  if (isMissing(path)) return { result: undefined, problem: 'no result file was written' };
  const json = readCoordinatorJson(path);
  if (json === undefined) return { result: undefined, problem: 'the result file is not readable JSON' };
  const parsed = CoordinatorResult.safeParse(json);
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

/** A malformed optional field is dropped, so the raw file is compared: asked for but unread is not the same as absent. */
function isPartlyUnread(json: unknown, result: CoordinatorResult): boolean {
  if (!isRecord(json)) return false;
  return (['user_action', 'proposal', 'choice'] as const).some((field) => json[field] !== undefined && json[field] !== null && result[field] === undefined);
}

/** Returns undefined when the file is missing, unparseable, off-schema, or a `done` without release evidence. */
export function readResult(path: string): CoordinatorResult | undefined {
  return readResultFile(path).result;
}

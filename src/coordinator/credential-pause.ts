// BULLPEN-133: a rejected GitHub credential is one global problem, not a problem with each ticket. The first
// rejection tells Leon once (naming the vault secret) and auto-starts wait; tickets stay Ready.
import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

export const GITHUB_TOKEN_SECRET = 'kv/projects/bullpen/github-token';
/** Auto-starts wait this long after the latest rejection; the next start after that is the probe. */
export const GITHUB_AUTH_PAUSE_MS = 30 * 60_000;
/** Leon hears about a rejected credential once per this long. */
export const GITHUB_AUTH_NOTICE_MS = 6 * 60 * 60_000;

const GITHUB_AUTH_STAGE = 'github_auth';
const GITHUB_AUTH_OK_STAGE = 'github_auth_ok';
const GITHUB_AUTH_ACTOR = 'bullpen';
const GITHUB_AUTH_PATTERN = /invalid username or token|bad credentials|authentication failed|requested url returned error: 401|\b401\b.*github|github.*\b401\b/i;

/** Whether a git or GitHub failure message says GitHub rejected Bullpen's credential. */
export function isGithubAuthFailure(message: string): boolean {
  return GITHUB_AUTH_PATTERN.test(message);
}

export const GITHUB_AUTH_REASON = `GitHub rejected Bullpen's token (vault secret ${GITHUB_TOKEN_SECRET}); the ticket is back in Ready and auto-starts wait until the token is replaced`;

function latestAuthEventAt(db: DatabaseSync, withinMs: number, now: Date, kind: 'warn' | 'error'): number | undefined {
  const since = new Date(now.getTime() - withinMs).toISOString();
  const row = db
    .prepare("SELECT MAX(ts) AS ts FROM events WHERE kind = ? AND ts >= ? AND json_extract(payload, '$.stage') = ?")
    .get(kind, since, GITHUB_AUTH_STAGE);
  const ts = row?.['ts'];
  return typeof ts === 'string' ? Date.parse(ts) : undefined;
}

/** Records a rejection (a `warn` event) and, the first time in GITHUB_AUTH_NOTICE_MS, the one `error` event Leon reads. */
export function recordGithubAuthFailure(db: DatabaseSync, redactor: Redactor, now: Date, where: { project: string; ticket: string }): void {
  appendEvent(db, redactor, { actor: GITHUB_AUTH_ACTOR, kind: 'warn', project: where.project, ticket: where.ticket, payload: { stage: GITHUB_AUTH_STAGE, secret: GITHUB_TOKEN_SECRET } });
  if (latestAuthEventAt(db, GITHUB_AUTH_NOTICE_MS, now, 'error') !== undefined) return;
  appendEvent(db, redactor, { actor: GITHUB_AUTH_ACTOR, kind: 'error', payload: { stage: GITHUB_AUTH_STAGE, message: GITHUB_AUTH_REASON } });
}

/** BULLPEN-153: the latest probe that found the credential accepted (a `health` event), within the pause window. */
function latestAuthOkAt(db: DatabaseSync, now: Date): number | undefined {
  const since = new Date(now.getTime() - GITHUB_AUTH_PAUSE_MS).toISOString();
  const row = db
    .prepare("SELECT MAX(ts) AS ts FROM events WHERE kind = 'health' AND ts >= ? AND json_extract(payload, '$.stage') = ?")
    .get(since, GITHUB_AUTH_OK_STAGE);
  const ts = row?.['ts'];
  return typeof ts === 'string' ? Date.parse(ts) : undefined;
}

/** Whether auto-starts should wait because GitHub rejected the credential recently and no later probe found it accepted. */
export function githubAuthPaused(db: DatabaseSync, now: Date): boolean {
  const rejectedAt = latestAuthEventAt(db, GITHUB_AUTH_PAUSE_MS, now, 'warn');
  if (rejectedAt === undefined) return false;
  const acceptedAt = latestAuthOkAt(db, now);
  return acceptedAt === undefined || acceptedAt < rejectedAt;
}

/** BULLPEN-153: the credential probe found every credential it could read accepted; this lifts a pause a rejection set. */
export function recordGithubAuthAccepted(db: DatabaseSync, redactor: Redactor): void {
  appendEvent(db, redactor, { actor: GITHUB_AUTH_ACTOR, kind: 'health', payload: { stage: GITHUB_AUTH_OK_STAGE } });
}

/**
 * BULLPEN-153: the probe got a 401 for one credential. Same pause and same once-per-6h notice as a rejection met by a
 * run, but naming the vault secret (its name, never its value) and no ticket.
 */
export function recordGithubProbeRejection(db: DatabaseSync, redactor: Redactor, now: Date, secretName: string): void {
  appendEvent(db, redactor, { actor: GITHUB_AUTH_ACTOR, kind: 'warn', payload: { stage: GITHUB_AUTH_STAGE, secret: secretName, source: 'probe' } });
  if (latestAuthEventAt(db, GITHUB_AUTH_NOTICE_MS, now, 'error') !== undefined) return;
  const message = `GitHub rejected Bullpen's credential at its periodic check (vault secret ${secretName}); auto-starts wait until it is replaced`;
  appendEvent(db, redactor, { actor: GITHUB_AUTH_ACTOR, kind: 'error', payload: { stage: GITHUB_AUTH_STAGE, message } });
}

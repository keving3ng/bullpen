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

/** Whether auto-starts should wait because GitHub rejected the credential recently. */
export function githubAuthPaused(db: DatabaseSync, now: Date): boolean {
  return latestAuthEventAt(db, GITHUB_AUTH_PAUSE_MS, now, 'warn') !== undefined;
}

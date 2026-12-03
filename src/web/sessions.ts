import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const TOKEN_BYTES = 32;
const LOGIN_TOKEN_TTL_MS = 10 * 60 * 1000;
export const SESSION_TTL_SECONDS = 12 * 60 * 60;
const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
export const SESSION_COOKIE_NAME = 'bullpen_session';
const KIND_LOGIN = 'login';
const KIND_SESSION = 'session';
const COOKIE_SEPARATOR = ';';
const COOKIE_VALUE_SEPARATOR = '=';
const NOT_USED = 0;
const USED = 1;

/** The stored form of a secret: only this SHA-256 is ever written to the database. */
function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

function newSecret(): string {
  return randomBytes(TOKEN_BYTES).toString('hex');
}

function insertRow(db: DatabaseSync, secret: string, kind: string, expiresAtMs: number): void {
  db.prepare('INSERT INTO web_sessions (id_hash, kind, expires_at, used) VALUES (?, ?, ?, ?)')
    .run(hashSecret(secret), kind, new Date(expiresAtMs).toISOString(), NOT_USED);
}

/** Expired rows are removed lazily, when a login token is issued (never on unauthenticated requests). */
function deleteExpired(db: DatabaseSync, now: Date): void {
  db.prepare('DELETE FROM web_sessions WHERE expires_at <= ?').run(now.toISOString());
}

/** Returns a raw single-use login token (valid 10 minutes); only its hash is stored. */
export function issueLoginToken(db: DatabaseSync, now: Date): string {
  deleteExpired(db, now);
  const token = newSecret();
  insertRow(db, token, KIND_LOGIN, now.getTime() + LOGIN_TOKEN_TTL_MS);
  return token;
}

/** True for a valid, unused, unexpired login token. Reads only: showing the sign-in page must not burn it. */
export function loginTokenUsable(db: DatabaseSync, token: string, now: Date): boolean {
  const row = db.prepare('SELECT 1 AS found FROM web_sessions WHERE id_hash = ? AND kind = ? AND used = ? AND expires_at > ?')
    .get(hashSecret(token), KIND_LOGIN, NOT_USED, now.toISOString());
  return row !== undefined;
}

/** Burns a valid, unused login token and returns a new raw session id (valid 12 h); undefined for any other token. */
export function exchangeLoginToken(db: DatabaseSync, token: string, now: Date): string | undefined {
  const burned = db.prepare('UPDATE web_sessions SET used = ? WHERE id_hash = ? AND kind = ? AND used = ? AND expires_at > ?')
    .run(USED, hashSecret(token), KIND_LOGIN, NOT_USED, now.toISOString());
  if (burned.changes !== 1) return undefined;
  const sessionId = newSecret();
  insertRow(db, sessionId, KIND_SESSION, now.getTime() + SESSION_TTL_MS);
  return sessionId;
}

/** Every `bullpen_session` value in a Cookie header (a browser may send several). */
export function readSessionCookies(cookieHeader: string | undefined): string[] {
  if (cookieHeader === undefined) return [];
  const values: string[] = [];
  for (const part of cookieHeader.split(COOKIE_SEPARATOR)) {
    const index = part.indexOf(COOKIE_VALUE_SEPARATOR);
    if (index === -1) continue;
    if (part.slice(0, index).trim() === SESSION_COOKIE_NAME) values.push(part.slice(index + 1).trim());
  }
  return values;
}

function isStoredSession(db: DatabaseSync, sessionId: string, now: Date): boolean {
  if (sessionId === '') return false;
  const row = db.prepare('SELECT 1 AS found FROM web_sessions WHERE id_hash = ? AND kind = ? AND expires_at > ?')
    .get(hashSecret(sessionId), KIND_SESSION, now.toISOString());
  return row !== undefined;
}

/** True when any session cookie in the header holds a session id whose hash is stored, unexpired, as a session. */
export function sessionValid(db: DatabaseSync, cookieHeader: string | undefined, now: Date): boolean {
  return readSessionCookies(cookieHeader).some((sessionId) => isStoredSession(db, sessionId, now));
}

/** A validated session as a long-lived connection keeps it: the stored hash and expiry, never the raw id. */
export interface SessionRecord {
  idHash: string;
  expiresAt: Date;
}

/** The first session cookie in the header that is stored, unexpired, as a session; undefined when none is. */
export function findSession(db: DatabaseSync, cookieHeader: string | undefined, now: Date): SessionRecord | undefined {
  for (const sessionId of readSessionCookies(cookieHeader)) {
    if (sessionId === '') continue;
    const idHash = hashSecret(sessionId);
    const row = db.prepare('SELECT expires_at FROM web_sessions WHERE id_hash = ? AND kind = ? AND expires_at > ?')
      .get(idHash, KIND_SESSION, now.toISOString());
    if (row !== undefined) return { idHash, expiresAt: new Date(String(row['expires_at'])) };
  }
  return undefined;
}

/** True while the record has not expired and its row is still stored (deleting rows ends the session). */
export function sessionRecordValid(db: DatabaseSync, record: SessionRecord, now: Date): boolean {
  if (now.getTime() >= record.expiresAt.getTime()) return false;
  const row = db.prepare('SELECT 1 AS found FROM web_sessions WHERE id_hash = ? AND kind = ? AND expires_at > ?')
    .get(record.idHash, KIND_SESSION, now.toISOString());
  return row !== undefined;
}

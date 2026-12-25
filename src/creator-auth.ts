import type { DatabaseSync } from 'node:sqlite';
import { epochSecondsField } from './clients/workbench.js';

export interface AuthCutover {
  since?: number;
}

export const NO_CUTOVER: AuthCutover = Object.freeze({});
export const UNKNOWN_CUTOVER: AuthCutover = Object.freeze({ since: 0 });

export interface CreatorAuthFields {
  createdByAuthenticated?: boolean;
  createdAt?: number;
}

export function creatorNameBelievable(ticket: CreatorAuthFields, cutover: AuthCutover): boolean {
  if (cutover.since === undefined) return true;
  if (ticket.createdByAuthenticated === true) return true;
  const createdAt = ticket.createdAt;
  return typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt > 0 && createdAt < cutover.since;
}

const AUTH_MODE_OFF = 'off';

const AUTHENTICATED_SINCE_KEY = 'authenticated_since';

export function parseAuthInfo(payload: unknown): AuthCutover | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  if (record['mode'] === AUTH_MODE_OFF) return NO_CUTOVER;
  if (AUTHENTICATED_SINCE_KEY in record && record[AUTHENTICATED_SINCE_KEY] === null) return NO_CUTOVER;
  const since = epochSecondsField(record[AUTHENTICATED_SINCE_KEY]);
  return since === undefined ? undefined : { since };
}

export const AUTH_CUTOVER_TTL_MS = 60_000;

export interface AuthCutoverSourceOptions {
  read: () => Promise<unknown>;
  now?: () => number;
  ttlMs?: number;
  store?: AuthCutoverStore;
  isAbsent?: (error: unknown) => boolean;
  onReadFailure?: (reason: ReadFailure) => void;
}

export type ReadFailure = 'absent' | 'unreachable' | 'unreadable';

export interface AuthCutoverStore {
  load(): AuthCutover | undefined;
  save(cutover: AuthCutover, seenAt: Date): void;
}

const CUTOVER_ROW_ID = 1;

export function sqliteAuthCutoverStore(db: DatabaseSync): AuthCutoverStore {
  return {
    load() {
      const row = db.prepare('SELECT since FROM auth_cutover WHERE id = ?').get(CUTOVER_ROW_ID);
      if (row === undefined) return undefined;
      const since = row['since'];
      return typeof since === 'number' && Number.isFinite(since) && since > 0 ? { since } : NO_CUTOVER;
    },
    save(cutover, seenAt) {
      db.prepare('INSERT INTO auth_cutover (id, since, seen_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET since = excluded.since, seen_at = excluded.seen_at')
        .run(CUTOVER_ROW_ID, cutover.since ?? null, seenAt.toISOString());
    },
  };
}

export function createAuthCutoverSource(opts: AuthCutoverSourceOptions): () => Promise<AuthCutover> {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? AUTH_CUTOVER_TTL_MS;
  let lastSeen: AuthCutover | undefined = opts.store?.load();
  let readAt: number | undefined;
  let inFlight: Promise<AuthCutover> | undefined;
  let lastFailure: ReadFailure | undefined;
  let current: AuthCutover | undefined;
  let unsaved = false;

  function trySave(cutover: AuthCutover): boolean {
    try {
      opts.store?.save(cutover, new Date(now()));
      return true;
    } catch {
      return false;
    }
  }

  function failed(reason: ReadFailure): AuthCutover {
    if (lastFailure !== reason) opts.onReadFailure?.(reason);
    lastFailure = reason;
    readAt = now();
    current = lastSeen ?? (reason === 'absent' ? NO_CUTOVER : UNKNOWN_CUTOVER);
    return current;
  }

  async function refresh(): Promise<AuthCutover> {
    let parsed: AuthCutover | undefined;
    try {
      parsed = parseAuthInfo(await opts.read());
    } catch (error) {
      return failed(opts.isAbsent?.(error) === true ? 'absent' : 'unreachable');
    }
    if (parsed === undefined) return failed('unreadable');
    lastFailure = undefined;
    if (unsaved || lastSeen === undefined || parsed.since !== lastSeen.since) unsaved = !trySave(parsed);
    lastSeen = parsed;
    current = parsed;
    readAt = now();
    return parsed;
  }

  return async () => {
    if (current !== undefined && readAt !== undefined && now() - readAt < ttlMs) return current;
    inFlight ??= refresh().finally(() => { inFlight = undefined; });
    return inFlight;
  };
}

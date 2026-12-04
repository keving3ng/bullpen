/**
 * BENCH-85 / BULLPEN-49: Workbench's `created_by` is self-asserted until bench-auth, so after Workbench's auth cutover
 * a creator name on a trust list counts only when Workbench also authenticated it. Shared by Tess's provenance
 * (src/triage/provenance.ts) and the self-ticket dispatch gate (src/dispatch-authority.ts).
 *
 * The rule: a trusted creator stands when there is no cutover (Workbench auth `off`, or no auth info endpoint), or the ticket's
 * `created_by_authenticated` is true, or its `created_at` is before `authenticated_since`. After the cutover a
 * missing field counts as unauthenticated (a missing `created_at` is never "before").
 *
 * Wire shape, confirmed with the bench-auth session (BENCH-85, workbench 10f7a74): GET /api/auth/info, no credential,
 * `{ mode: 'off' | 'warn' | 'enforce', login_configured, authenticated_since: <epoch seconds | null> }`.
 * `authenticated_since` is recorded on Workbench's first start in `enforce` and never moves; it is null through
 * `off` and `warn`, and null means no cutover: behaviour unchanged.
 */

import type { DatabaseSync } from 'node:sqlite';
import { epochSecondsField } from './clients/workbench.js';

/** Workbench's auth cutover as Bullpen last knew it. `since` undefined: no cutover, creators are judged by name only. */
export interface AuthCutover {
  /** Epoch seconds of Workbench's `authenticated_since`. */
  since?: number;
}

export const NO_CUTOVER: AuthCutover = Object.freeze({});
/**
 * Fail closed when Bullpen cannot tell the cutover and has never seen one: a cutover at the epoch, so no `created_at`
 * is before it and only creators Workbench authenticated are believed.
 */
export const UNKNOWN_CUTOVER: AuthCutover = Object.freeze({ since: 0 });

/** The ticket fields the rule reads (WorkbenchTicket has both, optional). */
export interface CreatorAuthFields {
  createdByAuthenticated?: boolean;
  createdAt?: number;
}

/** Whether the ticket's creator name may be believed under this cutover (the trust list is checked separately). */
export function creatorNameBelievable(ticket: CreatorAuthFields, cutover: AuthCutover): boolean {
  if (cutover.since === undefined) return true;
  if (ticket.createdByAuthenticated === true) return true;
  const createdAt = ticket.createdAt;
  return typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt > 0 && createdAt < cutover.since;
}

const AUTH_MODE_OFF = 'off';

const AUTHENTICATED_SINCE_KEY = 'authenticated_since';

/**
 * Parses Workbench's auth info. Mode `off` is no cutover, whatever else it says. An explicit
 * `authenticated_since: null` is no cutover in any mode (Workbench has never run in `enforce`). A valid
 * `authenticated_since` is the cutover. Anything else (not an object, the field missing, or a value that is
 * neither null nor a usable time) is undefined: unreadable, and the caller keeps the last value it saw.
 */
export function parseAuthInfo(payload: unknown): AuthCutover | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  if (record['mode'] === AUTH_MODE_OFF) return NO_CUTOVER;
  if (AUTHENTICATED_SINCE_KEY in record && record[AUTHENTICATED_SINCE_KEY] === null) return NO_CUTOVER;
  const since = epochSecondsField(record[AUTHENTICATED_SINCE_KEY]);
  return since === undefined ? undefined : { since };
}

/** How long a read of Workbench's auth info is reused. */
export const AUTH_CUTOVER_TTL_MS = 60_000;

export interface AuthCutoverSourceOptions {
  /** Reads Workbench's auth info (createWorkbenchAuthInfoReader); may throw. */
  read: () => Promise<unknown>;
  now?: () => number;
  ttlMs?: number;
  /**
   * Where the last cutover seen survives a restart, so a failed read after a restart still fails closed.
   * Absent: process memory only (tests).
   */
  store?: AuthCutoverStore;
  /**
   * True for a read error that means this Workbench has no auth info at all (a 404 from a Workbench before
   * bench-auth): with nothing seen before, that is no cutover. Absent: every read error fails closed.
   */
  isAbsent?: (error: unknown) => boolean;
  /** Called with a category only when a read fails and the previous read did not fail the same way (no log flood). */
  onReadFailure?: (reason: ReadFailure) => void;
}

export type ReadFailure = 'absent' | 'unreachable' | 'unreadable';

export interface AuthCutoverStore {
  load(): AuthCutover | undefined;
  save(cutover: AuthCutover, seenAt: Date): void;
}

const CUTOVER_ROW_ID = 1;

/** The `auth_cutover` row: the last cutover Bullpen read from Workbench (since NULL: mode off). */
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

/**
 * The current cutover, read from Workbench at most once per TTL. When a read fails or is unreadable it fails closed
 * to the last value seen, kept in the store across restarts (tickets created after that cutover still need
 * authentication). With no value ever seen it fails closed to UNKNOWN_CUTOVER (only authenticated creators), except
 * when Workbench has no auth info endpoint at all (`isAbsent`): that is a Workbench before bench-auth, so no cutover
 * and behaviour unchanged. A failed read is also reused for the TTL, so an outage costs one request timeout per TTL.
 */
export function createAuthCutoverSource(opts: AuthCutoverSourceOptions): () => Promise<AuthCutover> {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? AUTH_CUTOVER_TTL_MS;
  let lastSeen: AuthCutover | undefined = opts.store?.load();
  let readAt: number | undefined;
  let inFlight: Promise<AuthCutover> | undefined;
  let lastFailure: ReadFailure | undefined;
  let current: AuthCutover | undefined;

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
    if (parsed.since !== lastSeen?.since || lastSeen === undefined) {
      try {
        opts.store?.save(parsed, new Date(now()));
      } catch {
        // Kept in memory; the next change is saved again.
      }
    }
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

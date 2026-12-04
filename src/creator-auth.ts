/**
 * BENCH-85 / BULLPEN-49: Workbench's `created_by` is self-asserted until bench-auth, so after Workbench's auth cutover
 * a creator name on a trust list counts only when Workbench also authenticated it. Shared by Tess's provenance
 * (src/triage/provenance.ts) and the self-ticket dispatch gate (src/dispatch-authority.ts).
 *
 * The rule: a trusted creator stands when there is no cutover (Workbench auth `off`, or never read), or the ticket's
 * `created_by_authenticated` is true, or its `created_at` is before `authenticated_since`. After the cutover a
 * missing field counts as unauthenticated (a missing `created_at` is never "before").
 *
 * Wire shape assumed (GET /api/auth/info, not yet confirmed with the bench-auth session):
 * `{ mode: 'off' | 'warn' | 'enforce', authenticated_since: <epoch seconds | ISO 8601 | null> }`.
 */

/** Workbench's auth cutover as Bullpen last knew it. `since` undefined: no cutover, creators are judged by name only. */
export interface AuthCutover {
  /** Epoch seconds of Workbench's `authenticated_since`. */
  since?: number;
}

export const NO_CUTOVER: AuthCutover = Object.freeze({});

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
/** A value above this is taken as epoch milliseconds, not seconds (year 5138 in seconds). */
const MAX_EPOCH_SECONDS = 1e11;

function epochSeconds(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return value > MAX_EPOCH_SECONDS ? value / 1000 : value;
  }
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) || ms <= 0 ? undefined : ms / 1000;
}

/**
 * Parses Workbench's auth info. Mode `off` is no cutover, whatever else it says. Otherwise a valid
 * `authenticated_since` is the cutover. Anything else (not an object, a mode other than off with no usable
 * `authenticated_since`) is undefined: unreadable, and the caller keeps the last value it saw.
 */
export function parseAuthInfo(payload: unknown): AuthCutover | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  if (record['mode'] === AUTH_MODE_OFF) return NO_CUTOVER;
  const since = epochSeconds(record['authenticated_since']);
  return since === undefined ? undefined : { since };
}

/** How long a read of Workbench's auth info is reused. */
export const AUTH_CUTOVER_TTL_MS = 60_000;

export interface AuthCutoverSourceOptions {
  /** Reads Workbench's auth info (createWorkbenchAuthInfoReader); may throw. */
  read: () => Promise<unknown>;
  now?: () => number;
  ttlMs?: number;
  /** Called with a category only when a read fails and the previous read did not fail the same way (no log flood). */
  onReadFailure?: (reason: 'unreachable' | 'unreadable') => void;
}

/**
 * The current cutover, read from Workbench at most once per TTL. When a read fails or is unreadable it fails closed
 * to the last value seen (tickets created after that cutover still need authentication); with no value ever seen
 * there is no known cutover, so behaviour stays as before bench-auth. A failed read is retried on the next call.
 */
export function createAuthCutoverSource(opts: AuthCutoverSourceOptions): () => Promise<AuthCutover> {
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? AUTH_CUTOVER_TTL_MS;
  let lastSeen: AuthCutover | undefined;
  let readAt: number | undefined;
  let inFlight: Promise<AuthCutover> | undefined;
  let lastFailure: 'unreachable' | 'unreadable' | undefined;

  function failed(reason: 'unreachable' | 'unreadable'): AuthCutover {
    if (lastFailure !== reason) opts.onReadFailure?.(reason);
    lastFailure = reason;
    return lastSeen ?? NO_CUTOVER;
  }

  async function refresh(): Promise<AuthCutover> {
    let parsed: AuthCutover | undefined;
    try {
      parsed = parseAuthInfo(await opts.read());
    } catch {
      return failed('unreachable');
    }
    if (parsed === undefined) return failed('unreadable');
    lastFailure = undefined;
    lastSeen = parsed;
    readAt = now();
    return parsed;
  }

  return async () => {
    if (lastSeen !== undefined && readAt !== undefined && now() - readAt < ttlMs) return lastSeen;
    inFlight ??= refresh().finally(() => { inFlight = undefined; });
    return inFlight;
  };
}

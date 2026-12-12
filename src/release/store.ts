/**
 * BULLPEN-163: the release job's rows (table `self_releases`). At most one row is open (`preparing` or `submitted`) at a
 * time; the job opens one only when none is. A row survives a restart: Keg's deploy replaces the container that
 * submitted it, and the next beat finishes it from Keg's record. The table is created in src/store/db.ts.
 */
import type { DatabaseSync } from 'node:sqlite';

/** `preparing`: workspace, tests and reviewer, before Keg answered. `submitted`: Keg accepted it (self_deploy_id set). */
export type OpenReleaseState = 'preparing' | 'submitted';
/** How a release ended. `deferred`: Keg was frozen or rate limited; the job tries again after `retry_after`. */
export type EndedReleaseState = 'succeeded' | 'failed' | 'deferred' | 'abandoned';

export interface ReleaseRow {
  id: string;
  startedAt: string;
  head: string;
  /** Every ticket the release ships, oldest first; the anchor is one of them. */
  tickets: string[];
  /** The ticket Keg's credential and self-deploy name (provenance). */
  anchor: string;
  state: OpenReleaseState | EndedReleaseState;
  selfDeployId: string | undefined;
  credentialId: string | undefined;
}

export interface NewRelease {
  id: string;
  startedAt: string;
  head: string;
  tickets: readonly string[];
  anchor: string;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function rowOf(raw: Record<string, unknown>): ReleaseRow {
  const tickets: unknown = JSON.parse(String(raw['tickets']));
  return {
    id: String(raw['id']),
    startedAt: String(raw['started_at']),
    head: String(raw['head']),
    tickets: Array.isArray(tickets) ? tickets.map(String) : [],
    anchor: String(raw['anchor']),
    state: String(raw['state']) as ReleaseRow['state'],
    selfDeployId: optionalText(raw['self_deploy_id']),
    credentialId: optionalText(raw['credential_id']),
  };
}

/** The one open release, if any. */
export function openRelease(db: DatabaseSync): ReleaseRow | undefined {
  const raw = db.prepare("SELECT * FROM self_releases WHERE state IN ('preparing', 'submitted') ORDER BY started_at DESC LIMIT 1").get();
  return raw === undefined ? undefined : rowOf(raw);
}

export function insertRelease(db: DatabaseSync, release: NewRelease): void {
  db.prepare("INSERT INTO self_releases (id, started_at, head, tickets, anchor, state) VALUES (?, ?, ?, ?, ?, 'preparing')").run(
    release.id,
    release.startedAt,
    release.head,
    JSON.stringify(release.tickets),
    release.anchor,
  );
}

/** The minted Keg credential's id (never the token), so a restart can revoke it. Null once revoked. */
export function setCredentialId(db: DatabaseSync, id: string, credentialId: string | null): void {
  db.prepare('UPDATE self_releases SET credential_id = ? WHERE id = ?').run(credentialId, id);
}

export function markSubmitted(db: DatabaseSync, id: string, selfDeployId: string): void {
  db.prepare("UPDATE self_releases SET state = 'submitted', self_deploy_id = ? WHERE id = ?").run(selfDeployId, id);
}

export function endRelease(
  db: DatabaseSync,
  id: string,
  end: {
    state: EndedReleaseState;
    reason: string;
    at: string;
    retryAfter?: string;
  },
): void {
  db.prepare('UPDATE self_releases SET state = ?, reason = ?, ended_at = ?, retry_after = ? WHERE id = ?').run(
    end.state,
    end.reason,
    end.at,
    end.retryAfter ?? null,
    id,
  );
}

/** The latest retry time a deferred release set, if it is still in the future. */
export function retryAfter(db: DatabaseSync, nowIso: string): string | undefined {
  const raw = db.prepare('SELECT MAX(retry_after) AS until FROM self_releases WHERE retry_after IS NOT NULL').get();
  const until = optionalText(raw?.['until']);
  return until !== undefined && until > nowIso ? until : undefined;
}

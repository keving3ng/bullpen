import type { DatabaseSync } from 'node:sqlite';
import { DEFAULT_GITHUB_TOKEN_SECRET, githubTokenSecretOf, hasGuardedPush, KEG_CLI_TOKEN_SECRET, type ProjectConfig } from '../config.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

const PROTOTYPE_REPO_TOKEN = 'keg-prototype-repo-token:';

export function prototypeRepoCredential(prototype: string): string {
  return `${PROTOTYPE_REPO_TOKEN}${prototype}`;
}

export function githubSecretPath(name: string): string {
  if (name.startsWith(PROTOTYPE_REPO_TOKEN) || name.startsWith('kv/')) return name;
  return `kv/projects/bullpen/${name}`;
}

function describeCredential(path: string): string {
  return path.startsWith(PROTOTYPE_REPO_TOKEN) ? `the Keg-minted repo token of prototype ${path.slice(PROTOTYPE_REPO_TOKEN.length)}` : `vault secret ${path}`;
}

export class GithubCredentialError extends Error {
  constructor(readonly secret: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'GithubCredentialError';
  }
}
export const GITHUB_AUTH_PAUSE_MS = 30 * 60_000;
export const GITHUB_AUTH_NOTICE_MS = 6 * 60 * 60_000;

const GITHUB_AUTH_STAGE = 'github_auth';
const GITHUB_AUTH_OK_STAGE = 'github_auth_ok';
const GITHUB_AUTH_ACTOR = 'bullpen';
const GITHUB_AUTH_PATTERN = /invalid username or token|bad credentials|authentication failed|requested url returned error: 401|\b401\b.*github|github.*\b401\b/i;

export function isGithubAuthFailure(message: string): boolean {
  return GITHUB_AUTH_PATTERN.test(message);
}

export function githubAuthReason(secretName: string): string {
  return `GitHub rejected Bullpen's token (${describeCredential(githubSecretPath(secretName))}); the ticket is back in Ready and auto-starts wait until the token is replaced`;
}

function latestRejections(db: DatabaseSync, withinMs: number, now: Date): Map<string | null, number> {
  const since = new Date(now.getTime() - withinMs).toISOString();
  const rows = db
    .prepare("SELECT json_extract(payload, '$.secret') AS secret, MAX(ts) AS ts FROM events WHERE kind = 'warn' AND ts >= ? AND json_extract(payload, '$.stage') = ? GROUP BY secret")
    .all(since, GITHUB_AUTH_STAGE);
  const latest = new Map<string | null, number>();
  for (const row of rows) {
    const secret = row['secret'];
    const ts = row['ts'];
    if (typeof ts !== 'string') continue;
    const key = typeof secret === 'string' ? githubSecretPath(secret) : null;
    latest.set(key, Math.max(latest.get(key) ?? 0, Date.parse(ts)));
  }
  return latest;
}

function noticedRecently(db: DatabaseSync, now: Date, secretPath: string): boolean {
  const since = new Date(now.getTime() - GITHUB_AUTH_NOTICE_MS).toISOString();
  const row = db
    .prepare("SELECT 1 AS hit FROM events WHERE kind = 'error' AND ts >= ? AND json_extract(payload, '$.stage') = ? AND (json_extract(payload, '$.secret') IS NULL OR json_extract(payload, '$.secret') = ?) LIMIT 1")
    .get(since, GITHUB_AUTH_STAGE, secretPath);
  return row !== undefined;
}

export function recordGithubAuthFailure(db: DatabaseSync, redactor: Redactor, now: Date, where: { project: string; ticket: string; secretName: string }): void {
  const secret = githubSecretPath(where.secretName);
  appendEvent(db, redactor, { actor: GITHUB_AUTH_ACTOR, kind: 'warn', project: where.project, ticket: where.ticket, payload: { stage: GITHUB_AUTH_STAGE, secret } });
  if (noticedRecently(db, now, secret)) return;
  appendEvent(db, redactor, { actor: GITHUB_AUTH_ACTOR, kind: 'error', payload: { stage: GITHUB_AUTH_STAGE, secret, message: githubAuthReason(where.secretName) } });
}

function latestAuthOkAt(db: DatabaseSync, now: Date): number | undefined {
  const since = new Date(now.getTime() - GITHUB_AUTH_PAUSE_MS).toISOString();
  const row = db
    .prepare("SELECT MAX(ts) AS ts FROM events WHERE kind = 'health' AND ts >= ? AND json_extract(payload, '$.stage') = ?")
    .get(since, GITHUB_AUTH_OK_STAGE);
  const ts = row?.['ts'];
  return typeof ts === 'string' ? Date.parse(ts) : undefined;
}

export function pausedGithubSecrets(db: DatabaseSync, now: Date): Array<string | null> {
  const acceptedAt = latestAuthOkAt(db, now);
  return [...latestRejections(db, GITHUB_AUTH_PAUSE_MS, now)]
    .filter(([, rejectedAt]) => acceptedAt === undefined || acceptedAt < rejectedAt)
    .map(([secret]) => secret);
}

export function githubAuthPaused(db: DatabaseSync, now: Date): boolean {
  return pausedGithubSecrets(db, now).length > 0;
}

export function pauseCovers(paused: ReadonlyArray<string | null>, secretNames: readonly string[]): boolean {
  const wanted = new Set(secretNames.map(githubSecretPath));
  return paused.some((secret) => secret === null || wanted.has(secret));
}

export function githubSecretsUsedBy(project: Pick<ProjectConfig, 'githubTokenSecret' | 'prototype' | 'deniedPaths'>): string[] {
  const own = githubTokenSecretOf(project);
  if (hasGuardedPush(project)) return [own];
  if (project.prototype !== undefined) return [prototypeRepoCredential(project.prototype), DEFAULT_GITHUB_TOKEN_SECRET, KEG_CLI_TOKEN_SECRET];
  return [own, KEG_CLI_TOKEN_SECRET];
}

export function githubAuthPauseReason(db: DatabaseSync, now: Date): string | undefined {
  const paused = pausedGithubSecrets(db, now);
  if (paused.length === 0) return undefined;
  const named = paused.filter((secret): secret is string => secret !== null);
  const which = named.length === 0 ? 'a GitHub token' : named.map(describeCredential).join(', ');
  return `GitHub rejected Bullpen's token (${which}); tickets go back to Ready and auto-starts wait until it is replaced`;
}

export function recordGithubAuthAccepted(db: DatabaseSync, redactor: Redactor): void {
  appendEvent(db, redactor, { actor: GITHUB_AUTH_ACTOR, kind: 'health', payload: { stage: GITHUB_AUTH_OK_STAGE } });
}

export function recordGithubProbeRejection(db: DatabaseSync, redactor: Redactor, now: Date, secretName: string): void {
  const secret = githubSecretPath(secretName);
  appendEvent(db, redactor, { actor: GITHUB_AUTH_ACTOR, kind: 'warn', payload: { stage: GITHUB_AUTH_STAGE, secret, source: 'probe' } });
  if (noticedRecently(db, now, secret)) return;
  const message = `GitHub rejected Bullpen's credential at its periodic check (vault secret ${secret}); auto-starts wait until it is replaced`;
  appendEvent(db, redactor, { actor: GITHUB_AUTH_ACTOR, kind: 'error', payload: { stage: GITHUB_AUTH_STAGE, secret, message } });
}

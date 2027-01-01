import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { askButtons } from '../messaging/ask-buttons.js';
import type { Notifier } from '../messaging/notifier.js';
import { localParts } from '../scheduler/schedule.js';
import type { JobRunner } from '../scheduler/scheduler.js';
import { SecretError } from '../secrets.js';
import type { SecretMetadata, SecretName, SecretReader } from '../secrets.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { SECRET_POLICIES, secretAgeDays } from './policy.js';
import type { SecretPolicy } from './policy.js';

export type RotationOutcome = 'rotated' | 'not_due' | 'manual_due' | 'failed' | 'unread';

export interface SecretsDue {
  due: string[];
  unread: string[];
}

export interface SecretAgeDeps {
  db: DatabaseSync;
  redactor: Redactor;
  tz: string;
  now: () => Date;
  secrets: Pick<SecretReader, 'getSecretMetadata'>;
  writes: boolean;
  policies?: readonly SecretPolicy[];
}

export interface RotationTicket {
  title: string;
  description: string;
  acceptance: string;
  labels: string[];
  idempotencyKey: string;
}

export interface RotationDeps extends SecretAgeDeps {
  secrets: Pick<SecretReader, 'getSecret' | 'getSecretMetadata' | 'putSecret'>;
  notifier: Pick<Notifier, 'notify'>;
  fileTicket: (ticket: RotationTicket) => Promise<string>;
}

interface Provider {
  mint(): Promise<string>;
  verify(value: string): Promise<void>;
}

interface DueCheck {
  due: boolean;
  metadata: SecretMetadata;
}

const ROTATION_ACTOR = 'rotation';
const METADATA_STAGE = 'secret_metadata';
const RANDOM_VALUE_BYTES = 32;
const STORE_ERROR_STAGE = 'rotation_store';
const ROTATION_ERROR_STAGE = 'rotation';
const BAD_METADATA_CODE = 'bad_updated_time';
const FAILED_OUTCOMES: readonly RotationOutcome[] = ['failed', 'unread'];
const OUTCOME_STAGES = ['rotated', 'verify_failed', 'restored', 'restore_failed'];

function errorCode(error: unknown): string {
  if (error instanceof SecretError) return error.code;
  return error instanceof Error ? error.message : String(error);
}

function logStage(deps: SecretAgeDeps, secret: SecretName, stage: string, detail: Record<string, unknown> = {}): void {
  appendEvent(deps.db, deps.redactor, { actor: ROTATION_ACTOR, kind: 'rotation', payload: { secret, stage, ...detail } });
}

function localDay(now: Date, tz: string): string {
  const parts = localParts(now, tz);
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

function metadataErrorLoggedToday(deps: SecretAgeDeps, secret: SecretName, day: string): boolean {
  const row = deps.db
    .prepare(
      "SELECT 1 FROM events WHERE kind = 'error' AND actor = ? AND json_extract(payload, '$.stage') = ? "
        + "AND json_extract(payload, '$.secret') = ? AND json_extract(payload, '$.day') = ? LIMIT 1",
    )
    .get(ROTATION_ACTOR, METADATA_STAGE, secret, day);
  return row !== undefined;
}

function logMetadataFailure(deps: SecretAgeDeps, secret: SecretName, code: string): void {
  const day = localDay(deps.now(), deps.tz);
  if (metadataErrorLoggedToday(deps, secret, day)) return;
  appendEvent(deps.db, deps.redactor, { actor: ROTATION_ACTOR, kind: 'error', payload: { stage: METADATA_STAGE, secret, code, day } });
}

const ABSENT_STAGE = 'secret_absent';

function noteAbsentOnce(deps: SecretAgeDeps, secret: SecretName): void {
  const noted = deps.db
    .prepare("SELECT 1 FROM events WHERE kind = 'warn' AND actor = ? AND json_extract(payload, '$.stage') = ? AND json_extract(payload, '$.secret') = ? LIMIT 1")
    .get(ROTATION_ACTOR, ABSENT_STAGE, secret);
  if (noted !== undefined) return;
  appendEvent(deps.db, deps.redactor, { actor: ROTATION_ACTOR, kind: 'warn', payload: { stage: ABSENT_STAGE, secret } });
}

function isVaultDenial(error: unknown): boolean {
  return error instanceof SecretError && error.code === 'vault_auth_failed';
}

function logRotationError(deps: SecretAgeDeps, stage: string, secret: SecretName, code: string): void {
  appendEvent(deps.db, deps.redactor, { actor: ROTATION_ACTOR, kind: 'error', payload: { stage, secret, code } });
}

const TICKET_ACTOR = 'rotation_ticket';
const KEVIN_FIX_OPTIONS = ['Fixed, try again', 'Leave it for now'];

function lastRotatedEventId(db: DatabaseSync, secret: SecretName): number {
  const row = db
    .prepare("SELECT MAX(id) AS id FROM events WHERE kind = 'rotation' AND actor = ? AND json_extract(payload, '$.secret') = ? AND json_extract(payload, '$.stage') = 'rotated'")
    .get(ROTATION_ACTOR, secret);
  return Number(row?.['id'] ?? 0);
}

function streakTicket(db: DatabaseSync, secret: SecretName, since: number): string | undefined {
  const row = db
    .prepare("SELECT json_extract(payload, '$.ticket') AS ticket FROM events WHERE kind = 'warn' AND actor = ? AND json_extract(payload, '$.secret') = ? AND id > ? ORDER BY id DESC LIMIT 1")
    .get(TICKET_ACTOR, secret, since);
  return typeof row?.['ticket'] === 'string' ? row['ticket'] : undefined;
}

async function failureTicket(deps: RotationDeps, secret: SecretName, text: string, kevinOnly: boolean): Promise<string | undefined> {
  const since = lastRotatedEventId(deps.db, secret);
  const earlier = streakTicket(deps.db, secret, since);
  if (earlier !== undefined) return earlier;
  try {
    const ticket = await deps.fileTicket({
      title: `Secret rotation failed: ${secret}`,
      description: [text, '', kevinOnly ? 'Only Kevin can fix this: it needs vault access Bullpen does not have.' : 'An agent can look into this; the rotation job tries again each day.'].join('\n'),
      acceptance: `- ${secret} rotates again, or the ticket says why it should not.\n- The rotation job reports no failure for it.`,
      labels: kevinOnly ? ['rotation', 'human-step'] : ['rotation'],
      idempotencyKey: `rotation-${secret}-after-${since}`,
    });
    appendEvent(deps.db, deps.redactor, { actor: TICKET_ACTOR, kind: 'warn', payload: { stage: 'rotation_ticket', secret, ticket } });
    return ticket;
  } catch (error) {
    logStage(deps, secret, 'ticket_failed', { error: errorCode(error) });
    return undefined;
  }
}

async function reportFailure(deps: RotationDeps, secret: SecretName, text: string, kevinOnly: boolean): Promise<void> {
  const ticket = await failureTicket(deps, secret, text, kevinOnly);
  const tickets = ticket === undefined ? {} : { tickets: [{ id: ticket }] };
  const ref = `rotation:${secret}`;
  try {
    if (!kevinOnly) {
      await deps.notifier.notify({ kind: 'exception', message: 'rotation.failed', ref, text, ...tickets });
      return;
    }
    const question = `${text} Only you can fix this. Tell Leon when it is fixed?`;
    const askId = appendEvent(deps.db, deps.redactor, { actor: TICKET_ACTOR, kind: 'ask', payload: { question, options: KEVIN_FIX_OPTIONS } });
    await deps.notifier.notify({ kind: 'question', message: 'rotation.kevin_fix', ref, text: question, buttons: askButtons(askId, KEVIN_FIX_OPTIONS), decision: { tickets: ticket === undefined ? [] : [ticket], key: ref }, ...tickets });
  } catch (error) {
    logStage(deps, secret, 'notice_failed', { error: errorCode(error) });
  }
}

function unresolvedFailureVersion(deps: SecretAgeDeps, secret: SecretName): number | undefined {
  const placeholders = OUTCOME_STAGES.map(() => '?').join(', ');
  const row = deps.db
    .prepare(
      "SELECT json_extract(payload, '$.stage') AS stage, json_extract(payload, '$.version') AS version FROM events "
        + `WHERE kind = 'rotation' AND actor = ? AND json_extract(payload, '$.secret') = ? `
        + `AND json_extract(payload, '$.stage') IN (${placeholders}) ORDER BY events.id DESC LIMIT 1`,
    )
    .get(ROTATION_ACTOR, secret, ...OUTCOME_STAGES);
  if (row === undefined || row['stage'] === 'rotated') return undefined;
  const version = row['version'];
  return typeof version === 'number' ? version : undefined;
}

function isTracked(deps: SecretAgeDeps, policy: SecretPolicy): boolean {
  return deps.writes || policy.provider !== 'random';
}

function isDue(deps: SecretAgeDeps, policy: SecretPolicy, metadata: SecretMetadata, age: number): boolean {
  if (age >= policy.actAtDays) return true;
  const failedAt = unresolvedFailureVersion(deps, policy.name);
  return failedAt !== undefined && metadata.version <= failedAt;
}

async function checkDue(deps: SecretAgeDeps, policy: SecretPolicy): Promise<DueCheck | 'absent' | 'unread'> {
  let metadata: SecretMetadata;
  try {
    metadata = await deps.secrets.getSecretMetadata(policy.name);
  } catch (error) {
    if (policy.mayBeAbsent === true && error instanceof SecretError && error.code === 'vault_secret_missing') {
      noteAbsentOnce(deps, policy.name);
      return 'absent';
    }
    logMetadataFailure(deps, policy.name, errorCode(error));
    return 'unread';
  }
  const age = secretAgeDays(metadata.updatedTime, deps.now());
  if (age === undefined) {
    logMetadataFailure(deps, policy.name, BAD_METADATA_CODE);
    return 'unread';
  }
  return { due: isDue(deps, policy, metadata, age), metadata };
}

export function createSecretsDue(deps: SecretAgeDeps): () => Promise<SecretsDue> {
  return async () => {
    const due: string[] = [];
    const unread: string[] = [];
    for (const policy of deps.policies ?? SECRET_POLICIES) {
      if (!isTracked(deps, policy)) continue;
      const check = await checkDue(deps, policy);
      if (check === 'unread') unread.push(policy.name);
      else if (check !== 'absent' && check.due) due.push(policy.name);
    }
    return { due, unread };
  };
}

function randomProvider(deps: RotationDeps, policy: SecretPolicy): Provider {
  return {
    async mint() {
      return randomBytes(RANDOM_VALUE_BYTES).toString('hex');
    },
    async verify(value) {
      const readBack = await deps.secrets.getSecret(policy.name);
      if (readBack !== value) throw new Error('read-back does not match the written version');
    },
  };
}

function providerFor(deps: RotationDeps, policy: SecretPolicy): Provider | undefined {
  if (!deps.writes) return undefined;
  if (policy.provider === 'random') return randomProvider(deps, policy);
  return undefined;
}

export function hasRotatedBefore(db: DatabaseSync, secret: SecretName): boolean {
  const row = db
    .prepare(
      "SELECT 1 FROM events WHERE kind = 'rotation' AND actor = ? AND json_extract(payload, '$.secret') = ? "
        + "AND json_extract(payload, '$.stage') = 'rotated' LIMIT 1",
    )
    .get(ROTATION_ACTOR, secret);
  return row !== undefined;
}

function needsFirstRotation(deps: RotationDeps, policy: SecretPolicy): boolean {
  return deps.writes && policy.provider === 'random' && !hasRotatedBefore(deps.db, policy.name);
}

async function restorePrevious(deps: RotationDeps, policy: SecretPolicy, previous: string, failedVersion: number): Promise<void> {
  try {
    const version = await deps.secrets.putSecret(policy.name, previous, failedVersion);
    logStage(deps, policy.name, 'restored', { version });
    await reportFailure(deps, policy.name, `Rotation of ${policy.name} failed verification; the previous value was restored as version ${version}.`, false);
  } catch (error) {
    logStage(deps, policy.name, 'restore_failed', { error: errorCode(error), version: failedVersion });
    await reportFailure(deps, policy.name, `Rotation of ${policy.name} failed verification and restoring the previous value failed too.`, true);
  }
}

async function rotateWith(deps: RotationDeps, policy: SecretPolicy, provider: Provider, fromVersion: number): Promise<RotationOutcome> {
  const previous = await deps.secrets.getSecret(policy.name);
  const minted = await provider.mint();
  deps.redactor.register(minted);
  logStage(deps, policy.name, 'minted');

  let version: number;
  try {
    version = await deps.secrets.putSecret(policy.name, minted, fromVersion);
  } catch (error) {
    logStage(deps, policy.name, 'store_failed', { error: errorCode(error), cas: fromVersion });
    logRotationError(deps, STORE_ERROR_STAGE, policy.name, errorCode(error));
    await reportFailure(deps, policy.name, `Rotation of ${policy.name} could not store the new value (${errorCode(error)}); nothing was changed.`, isVaultDenial(error));
    return 'failed';
  }
  logStage(deps, policy.name, 'stored', { fromVersion, version });

  try {
    await provider.verify(minted);
  } catch (error) {
    logStage(deps, policy.name, 'verify_failed', { error: errorCode(error), version });
    await restorePrevious(deps, policy, previous, version);
    return 'failed';
  }
  logStage(deps, policy.name, 'verified', { version });
  logStage(deps, policy.name, 'rotated', { fromVersion, version });
  return 'rotated';
}

export async function rotateSecret(deps: RotationDeps, policy: SecretPolicy): Promise<RotationOutcome> {
  if (!isTracked(deps, policy)) return 'not_due';
  const check = await checkDue(deps, policy);
  if (check === 'unread') return 'unread';
  if (check === 'absent') return 'not_due';
  if (!check.due && !needsFirstRotation(deps, policy)) return 'not_due';
  const provider = providerFor(deps, policy);
  if (provider === undefined) return 'manual_due';
  try {
    return await rotateWith(deps, policy, provider, check.metadata.version);
  } catch (error) {
    logStage(deps, policy.name, 'failed', { error: errorCode(error) });
    logRotationError(deps, ROTATION_ERROR_STAGE, policy.name, errorCode(error));
    await reportFailure(deps, policy.name, `Rotation of ${policy.name} failed (${errorCode(error)}).`, isVaultDenial(error));
    return 'failed';
  }
}

export function createRotationRunner(deps: RotationDeps): JobRunner {
  return async () => {
    const outcomes: Record<string, RotationOutcome> = {};
    for (const policy of deps.policies ?? SECRET_POLICIES) {
      outcomes[policy.name] = await rotateSecret(deps, policy);
    }
    appendEvent(deps.db, deps.redactor, { actor: ROTATION_ACTOR, kind: 'rotation', payload: { stage: 'run', writes: deps.writes, outcomes } });
    return Object.values(outcomes).some((outcome) => FAILED_OUTCOMES.includes(outcome)) ? 'error' : 'ok';
  };
}

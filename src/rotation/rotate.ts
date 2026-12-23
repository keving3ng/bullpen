import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Notifier } from '../messaging/notifier.js';
import { localParts } from '../scheduler/schedule.js';
import type { JobRunner } from '../scheduler/scheduler.js';
import { SecretError } from '../secrets.js';
import type { SecretMetadata, SecretName, SecretReader } from '../secrets.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { SECRET_POLICIES, secretAgeDays } from './policy.js';
import type { SecretPolicy } from './policy.js';

/**
 * Secret age checks and rotation (Task B11). Every step logs a `rotation` event holding the secret
 * name and KV versions, never a value. Generated values are registered with the redactor before
 * anything else touches them. Only `random` secrets (the canary) are ever written.
 */

export type RotationOutcome = 'rotated' | 'not_due' | 'manual_due' | 'failed';

export interface SecretAgeDeps {
  db: DatabaseSync;
  redactor: Redactor;
  tz: string;
  now: () => Date;
  secrets: Pick<SecretReader, 'getSecretMetadata'>;
  /** BULLPEN_ROTATION_WRITES. Off: nothing is minted or written; a due secret is only reported. */
  writes: boolean;
  /** The policy table (BULLPEN_CANARY_MAX_AGE_DAYS sets the canary's age); default SECRET_POLICIES. */
  policies?: readonly SecretPolicy[];
}

export interface RotationDeps extends SecretAgeDeps {
  secrets: Pick<SecretReader, 'getSecret' | 'getSecretMetadata' | 'putSecret'>;
  notifier: Pick<Notifier, 'notify'>;
}

/** How one provider makes and checks a value. */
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
/** `error` event stage of a rotation that could not store its new value (e.g. a vault policy 403). */
const STORE_ERROR_STAGE = 'rotation_store';
/** `error` event stage of any other rotation failure. */
const ROTATION_ERROR_STAGE = 'rotation';
const BAD_METADATA_CODE = 'bad_updated_time';
/** Stages that end a rotation attempt. Any but `rotated` leaves the secret due (see unresolvedFailureVersion). */
const OUTCOME_STAGES = ['rotated', 'verify_failed', 'restored', 'restore_failed'];

// ---- events ----------------------------------------------------------------------------------------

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

/** One `error` event per secret per local day; the dedupe reads the event log, so it survives a restart. */
function logMetadataFailure(deps: SecretAgeDeps, secret: SecretName, code: string): void {
  const day = localDay(deps.now(), deps.tz);
  if (metadataErrorLoggedToday(deps, secret, day)) return;
  appendEvent(deps.db, deps.redactor, { actor: ROTATION_ACTOR, kind: 'error', payload: { stage: METADATA_STAGE, secret, code, day } });
}

const ABSENT_STAGE = 'secret_absent';

/** BULLPEN-57: an optional secret that is not stored is noted once (a `warn`, never repeated: the dedupe reads the event log). */
function noteAbsentOnce(deps: SecretAgeDeps, secret: SecretName): void {
  const noted = deps.db
    .prepare("SELECT 1 FROM events WHERE kind = 'warn' AND actor = ? AND json_extract(payload, '$.stage') = ? AND json_extract(payload, '$.secret') = ? LIMIT 1")
    .get(ROTATION_ACTOR, ABSENT_STAGE, secret);
  if (noted !== undefined) return;
  appendEvent(deps.db, deps.redactor, { actor: ROTATION_ACTOR, kind: 'warn', payload: { stage: ABSENT_STAGE, secret } });
}

function logRotationError(deps: SecretAgeDeps, stage: string, secret: SecretName, code: string): void {
  appendEvent(deps.db, deps.redactor, { actor: ROTATION_ACTOR, kind: 'error', payload: { stage, secret, code } });
}

async function sendException(deps: RotationDeps, secret: SecretName, text: string): Promise<void> {
  try {
    await deps.notifier.notify({ kind: 'exception', message: 'rotation.failed', ref: `rotation:${secret}`, text });
  } catch (error) {
    logStage(deps, secret, 'notice_failed', { error: errorCode(error) });
  }
}

// ---- age ---------------------------------------------------------------------------------------------

/**
 * When the last rotation attempt on this secret ended without `rotated`, the KV version it left
 * behind. A restore writes a new version, which resets `updated_time`, so age alone would hide the
 * failure for another actAtDays. Undefined when the last attempt succeeded or there was none.
 */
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

/** A random secret nobody can rotate (writes off) is neither checked nor reported. */
function isTracked(deps: SecretAgeDeps, policy: SecretPolicy): boolean {
  return deps.writes || policy.provider !== 'random';
}

function isDue(deps: SecretAgeDeps, policy: SecretPolicy, metadata: SecretMetadata, age: number): boolean {
  if (age >= policy.actAtDays) return true;
  // Still due after a failed attempt, until someone writes a newer version than the one it left.
  const failedAt = unresolvedFailureVersion(deps, policy.name);
  return failedAt !== undefined && metadata.version <= failedAt;
}

/** Undefined when the metadata cannot be read or parsed (logged, and treated as not due). */
async function checkDue(deps: SecretAgeDeps, policy: SecretPolicy): Promise<DueCheck | undefined> {
  let metadata: SecretMetadata;
  try {
    metadata = await deps.secrets.getSecretMetadata(policy.name);
  } catch (error) {
    if (policy.mayBeAbsent === true && error instanceof SecretError && error.code === 'vault_secret_missing') {
      noteAbsentOnce(deps, policy.name);
      return undefined;
    }
    logMetadataFailure(deps, policy.name, errorCode(error));
    return undefined;
  }
  const age = secretAgeDays(metadata.updatedTime, deps.now());
  if (age === undefined) {
    logMetadataFailure(deps, policy.name, BAD_METADATA_CODE);
    return undefined;
  }
  return { due: isDue(deps, policy, metadata, age), metadata };
}

/**
 * The heartbeat's `secretsDue` check. Names come from the static SECRET_POLICIES table, never from
 * the vault, so they are safe in a prompt unfenced. Never rejects.
 */
export function createSecretsDue(deps: SecretAgeDeps): () => Promise<string[]> {
  return async () => {
    const due: string[] = [];
    for (const policy of deps.policies ?? SECRET_POLICIES) {
      if (!isTracked(deps, policy)) continue;
      const check = await checkDue(deps, policy);
      if (check?.due === true) due.push(policy.name);
    }
    return due;
  };
}

// ---- providers ----------------------------------------------------------------------------------------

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

/** Undefined when Bullpen may not rotate this secret itself: manual, or writes off. */
function providerFor(deps: RotationDeps, policy: SecretPolicy): Provider | undefined {
  if (!deps.writes) return undefined;
  if (policy.provider === 'random') return randomProvider(deps, policy);
  return undefined;
}

/** Whether the event log holds a successful rotation of this secret. */
export function hasRotatedBefore(db: DatabaseSync, secret: SecretName): boolean {
  const row = db
    .prepare(
      "SELECT 1 FROM events WHERE kind = 'rotation' AND actor = ? AND json_extract(payload, '$.secret') = ? "
        + "AND json_extract(payload, '$.stage') = 'rotated' LIMIT 1",
    )
    .get(ROTATION_ACTOR, secret);
  return row !== undefined;
}

/**
 * The write path is proven once: with writes on, a `random` secret never rotated successfully is due
 * whatever its age. Only the rotation job applies this (the heartbeat does not report it).
 */
function needsFirstRotation(deps: RotationDeps, policy: SecretPolicy): boolean {
  return deps.writes && policy.provider === 'random' && !hasRotatedBefore(deps.db, policy.name);
}

// ---- rotation ------------------------------------------------------------------------------------------

async function restorePrevious(deps: RotationDeps, policy: SecretPolicy, previous: string, failedVersion: number): Promise<void> {
  try {
    const version = await deps.secrets.putSecret(policy.name, previous, failedVersion);
    logStage(deps, policy.name, 'restored', { version });
    await sendException(deps, policy.name, `Rotation of ${policy.name} failed verification; the previous value was restored as version ${version}.`);
  } catch (error) {
    logStage(deps, policy.name, 'restore_failed', { error: errorCode(error), version: failedVersion });
    await sendException(deps, policy.name, `Rotation of ${policy.name} failed verification and restoring the previous value failed too. Check it now.`);
  }
}

/** Mint, store with CAS, verify: the order the brief pins. */
async function rotateWith(deps: RotationDeps, policy: SecretPolicy, provider: Provider, fromVersion: number): Promise<RotationOutcome> {
  const previous = await deps.secrets.getSecret(policy.name);
  const minted = await provider.mint();
  deps.redactor.register(minted);
  logStage(deps, policy.name, 'minted');

  let version: number;
  try {
    version = await deps.secrets.putSecret(policy.name, minted, fromVersion);
  } catch (error) {
    // The stored value is untouched. A policy denial (403) lands here: logged, never thrown.
    logStage(deps, policy.name, 'store_failed', { error: errorCode(error), cas: fromVersion });
    logRotationError(deps, STORE_ERROR_STAGE, policy.name, errorCode(error));
    await sendException(deps, policy.name, `Rotation of ${policy.name} could not store the new value (${errorCode(error)}); nothing was changed.`);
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

/**
 * Checks one secret's age and, when due and Bullpen may rotate it, rotates it. A due secret Bullpen
 * cannot rotate (manual, writes off) is `manual_due`. With writes off a `random` secret is not
 * checked at all (`not_due`): nobody can act on it. A `random` secret never rotated successfully
 * is due at any age (proves the write path). Never rejects.
 */
export async function rotateSecret(deps: RotationDeps, policy: SecretPolicy): Promise<RotationOutcome> {
  if (!isTracked(deps, policy)) return 'not_due';
  const check = await checkDue(deps, policy);
  if (check === undefined) return 'not_due';
  if (!check.due && !needsFirstRotation(deps, policy)) return 'not_due';
  const provider = providerFor(deps, policy);
  if (provider === undefined) return 'manual_due';
  try {
    return await rotateWith(deps, policy, provider, check.metadata.version);
  } catch (error) {
    logStage(deps, policy.name, 'failed', { error: errorCode(error) });
    logRotationError(deps, ROTATION_ERROR_STAGE, policy.name, errorCode(error));
    await sendException(deps, policy.name, `Rotation of ${policy.name} failed (${errorCode(error)}).`);
    return 'failed';
  }
}

/**
 * The `rotation` job (seed job `secret-rotation`, daily 03:30). Walks SECRET_POLICIES and logs one
 * summary `rotation` event. It sends no reminder: the heartbeat wakes Leon on `secret_due`.
 */
export function createRotationRunner(deps: RotationDeps): JobRunner {
  return async () => {
    const outcomes: Record<string, RotationOutcome> = {};
    for (const policy of deps.policies ?? SECRET_POLICIES) {
      outcomes[policy.name] = await rotateSecret(deps, policy);
    }
    appendEvent(deps.db, deps.redactor, { actor: ROTATION_ACTOR, kind: 'rotation', payload: { stage: 'run', writes: deps.writes, outcomes } });
    return Object.values(outcomes).includes('failed') ? 'error' : 'ok';
  };
}

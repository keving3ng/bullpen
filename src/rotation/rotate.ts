import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createKegClient } from '../clients/keg.js';
import type { KegClientOptions } from '../clients/keg.js';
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
 * name, versions and Keg credential ids, never a value. Minted values are registered with the
 * redactor before anything else touches them.
 */

export type RotationOutcome = 'rotated' | 'not_due' | 'manual_due' | 'failed';

/** Keg credential operations for a service token. Absent until Keg offers them to Bullpen (INFRA-56). */
export interface KegCredentialOps {
  mint(service: string): Promise<{ id: string; token: string }>;
  revoke(id: string): Promise<void>;
  /** Resolves when Keg accepts `token` for `service` (serviceStatus with the new token); rejects otherwise. */
  verify(service: string, token: string): Promise<void>;
}

export interface SecretAgeDeps {
  db: DatabaseSync;
  redactor: Redactor;
  tz: string;
  now: () => Date;
  secrets: Pick<SecretReader, 'getSecretMetadata'>;
  /** BULLPEN_ROTATION_WRITES. Off: nothing is minted or written; a due secret is only reported. */
  writes: boolean;
}

export interface RotationDeps extends SecretAgeDeps {
  secrets: Pick<SecretReader, 'getSecret' | 'getSecretMetadata' | 'putSecret'>;
  notifier: Pick<Notifier, 'notify'>;
  keg?: KegCredentialOps;
}

/** How one provider makes, checks and retires a value. */
interface Provider {
  mint(): Promise<{ value: string; credentialId?: string }>;
  verify(value: string): Promise<void>;
  /** The credential the current value belongs to, if Bullpen knows it; undefined for random values. */
  retire?: () => Promise<RetireResult>;
}

type RetireResult = { revoked: string } | { skipped: 'unknown_previous_credential' };

interface DueCheck {
  due: boolean;
  metadata: SecretMetadata;
}

const ROTATION_ACTOR = 'rotation';
const METADATA_STAGE = 'secret_metadata';
const RANDOM_VALUE_BYTES = 32;
const KEG_TOKEN_PREFIX = 'keg-token-';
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

async function sendException(deps: RotationDeps, secret: SecretName, text: string): Promise<void> {
  try {
    await deps.notifier.notify({ kind: 'exception', ref: `rotation:${secret}`, text });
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
    for (const policy of SECRET_POLICIES) {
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
      return { value: randomBytes(RANDOM_VALUE_BYTES).toString('hex') };
    },
    async verify(value) {
      const readBack = await deps.secrets.getSecret(policy.name);
      if (readBack !== value) throw new Error('read-back does not match the written version');
    },
  };
}

/** The credential id stored with the last successful rotation of this secret, if any. */
function previousCredentialId(deps: RotationDeps, secret: SecretName): string | undefined {
  const row = deps.db
    .prepare(
      "SELECT json_extract(payload, '$.credentialId') AS credential_id FROM events WHERE kind = 'rotation' AND actor = ? "
        + "AND json_extract(payload, '$.secret') = ? AND json_extract(payload, '$.stage') = 'rotated' ORDER BY events.id DESC LIMIT 1",
    )
    .get(ROTATION_ACTOR, secret);
  const id = row?.['credential_id'];
  return typeof id === 'string' ? id : undefined;
}

function kegProvider(deps: RotationDeps, keg: KegCredentialOps, policy: SecretPolicy): Provider {
  const service = policy.name.slice(KEG_TOKEN_PREFIX.length);
  const previousId = previousCredentialId(deps, policy.name);
  return {
    async mint() {
      const credential = await keg.mint(service);
      return { value: credential.token, credentialId: credential.id };
    },
    async verify(value) {
      await keg.verify(service, value);
    },
    async retire() {
      if (previousId === undefined) return { skipped: 'unknown_previous_credential' };
      await keg.revoke(previousId);
      return { revoked: previousId };
    },
  };
}

/** Undefined when Bullpen may not rotate this secret itself: manual, writes off, or no Keg ops. */
function providerFor(deps: RotationDeps, policy: SecretPolicy): Provider | undefined {
  if (!deps.writes) return undefined;
  if (policy.provider === 'random') return randomProvider(deps, policy);
  if (policy.provider === 'keg' && deps.keg !== undefined) return kegProvider(deps, deps.keg, policy);
  return undefined;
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

async function retireOld(deps: RotationDeps, policy: SecretPolicy, provider: Provider): Promise<void> {
  if (provider.retire === undefined) return;
  try {
    const result = await provider.retire();
    if ('revoked' in result) logStage(deps, policy.name, 'revoked', { credentialId: result.revoked });
    else logStage(deps, policy.name, 'revoke_skipped', { reason: result.skipped });
  } catch (error) {
    logStage(deps, policy.name, 'revoke_failed', { error: errorCode(error) });
    await sendException(deps, policy.name, `Rotated ${policy.name}, but revoking the previous credential failed. Revoke it by hand.`);
  }
}

/** Mint, store with CAS, verify, revoke: the order the brief pins. */
async function rotateWith(deps: RotationDeps, policy: SecretPolicy, provider: Provider, fromVersion: number): Promise<RotationOutcome> {
  const previous = await deps.secrets.getSecret(policy.name);
  const minted = await provider.mint();
  deps.redactor.register(minted.value);
  const credential = minted.credentialId !== undefined ? { credentialId: minted.credentialId } : {};
  logStage(deps, policy.name, 'minted', credential);

  let version: number;
  try {
    version = await deps.secrets.putSecret(policy.name, minted.value, fromVersion);
  } catch (error) {
    // Nothing is revoked: the stored value is untouched, and the new credential (if any) was never stored.
    logStage(deps, policy.name, 'store_failed', { error: errorCode(error), cas: fromVersion, ...credential });
    await sendException(deps, policy.name, `Rotation of ${policy.name} could not store the new value (${errorCode(error)}); nothing was changed.`);
    return 'failed';
  }
  logStage(deps, policy.name, 'stored', { fromVersion, version });

  try {
    await provider.verify(minted.value);
  } catch (error) {
    logStage(deps, policy.name, 'verify_failed', { error: errorCode(error), version, ...credential });
    await restorePrevious(deps, policy, previous, version);
    return 'failed';
  }
  logStage(deps, policy.name, 'verified', { version });

  await retireOld(deps, policy, provider);
  logStage(deps, policy.name, 'rotated', { fromVersion, version, ...credential });
  return 'rotated';
}

/**
 * Checks one secret's age and, when due and Bullpen may rotate it, rotates it. A due secret Bullpen
 * cannot rotate (manual, writes off, no Keg ops) is `manual_due`. With writes off a `random` secret is
 * not checked at all (`not_due`): nobody can act on it. Never rejects.
 */
export async function rotateSecret(deps: RotationDeps, policy: SecretPolicy): Promise<RotationOutcome> {
  if (!isTracked(deps, policy)) return 'not_due';
  const check = await checkDue(deps, policy);
  if (check === undefined || !check.due) return 'not_due';
  const provider = providerFor(deps, policy);
  if (provider === undefined) return 'manual_due';
  try {
    return await rotateWith(deps, policy, provider, check.metadata.version);
  } catch (error) {
    logStage(deps, policy.name, 'failed', { error: errorCode(error) });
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
    for (const policy of SECRET_POLICIES) {
      outcomes[policy.name] = await rotateSecret(deps, policy);
    }
    appendEvent(deps.db, deps.redactor, { actor: ROTATION_ACTOR, kind: 'rotation', payload: { stage: 'run', writes: deps.writes, outcomes } });
    return Object.values(outcomes).includes('failed') ? 'error' : 'ok';
  };
}

/** Verifies a freshly minted Keg token by reading the service status with it. */
export function createKegTokenVerifier(options: Omit<KegClientOptions, 'getToken'>): (service: string, token: string) => Promise<void> {
  return async (service, token) => {
    const client = createKegClient({ ...options, getToken: async () => token });
    await client.serviceStatus(service);
  };
}

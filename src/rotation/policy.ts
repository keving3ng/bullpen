import type { SecretName } from '../secrets.js';

/**
 * How each Bullpen secret is kept fresh (Task B11).
 * - `random`: Bullpen generates the value itself (the rotation canary). The vault policy lets
 *   Bullpen write only this one (INFRA-55).
 * - `manual`: Kevin rotates it; Bullpen only reminds.
 * Keg service tokens are not rotated: runs use minted, expiring credentials (INFRA-57 design A).
 */
export interface SecretPolicy {
  name: SecretName;
  provider: 'random' | 'manual';
  maxAgeDays: number;
  actAtDays: number;
  /** Not stored yet is expected (a fallback covers it): a missing secret is skipped and noted once (a `warn` event), not logged as an error every day. */
  mayBeAbsent?: boolean;
}

/** The canary's default max and act-at age (BULLPEN_CANARY_MAX_AGE_DAYS overrides it). */
export const DEFAULT_CANARY_MAX_AGE_DAYS = 7;

const CANARY_SECRET: SecretName = 'rotation-canary';

/** Every policy except the canary, whose age is configurable. */
const FIXED_POLICIES: readonly SecretPolicy[] = [
  { name: 'github-token', provider: 'manual', maxAgeDays: 90, actAtDays: 76 },
  // BULLPEN-61: the machine account's classic PAT for jonas-config (projects.json github_token_secret); same as github-token.
  { name: 'github-token-infra', provider: 'manual', maxAgeDays: 90, actAtDays: 76 },
  // BULLPEN-63: Kevin's fine-grained, read-only token for the Keg CLI repo (jonas-config); may be absent until stored.
  { name: 'github-keg-cli-token', provider: 'manual', maxAgeDays: 90, actAtDays: 76, mayBeAbsent: true },
  { name: 'claude-oauth-token', provider: 'manual', maxAgeDays: 365, actAtDays: 351 },
  { name: 'telegram-bot-token', provider: 'manual', maxAgeDays: 365, actAtDays: 351 },
  // BULLPEN-57: overflow is simply off while this is not stored.
  { name: 'anthropic-overflow-key', provider: 'manual', maxAgeDays: 365, actAtDays: 351, mayBeAbsent: true },
  // BULLPEN-159: the OpenRouter tier is simply off while this is not stored.
  { name: 'openrouter-overflow-key', provider: 'manual', maxAgeDays: 365, actAtDays: 351, mayBeAbsent: true },
  { name: 'keg-minter-token', provider: 'manual', maxAgeDays: 365, actAtDays: 351 },
];

/** The policy table with the canary rotated every `canaryMaxAgeDays` days (max age = act-at age). */
export function secretPolicies(canaryMaxAgeDays: number): readonly SecretPolicy[] {
  const canary: SecretPolicy = { name: CANARY_SECRET, provider: 'random', maxAgeDays: canaryMaxAgeDays, actAtDays: canaryMaxAgeDays };
  return [canary, ...FIXED_POLICIES];
}

/** The table at the default canary age. */
export const SECRET_POLICIES: readonly SecretPolicy[] = secretPolicies(DEFAULT_CANARY_MAX_AGE_DAYS);

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole and fractional days since `updatedTime`; undefined when the timestamp does not parse. */
export function secretAgeDays(updatedTime: string, now: Date): number | undefined {
  const written = Date.parse(updatedTime);
  if (Number.isNaN(written)) return undefined;
  return (now.getTime() - written) / DAY_MS;
}

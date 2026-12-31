import type { SecretName } from '../secrets.js';

export interface SecretPolicy {
  name: SecretName;
  provider: 'random' | 'manual';
  maxAgeDays: number;
  actAtDays: number;
  mayBeAbsent?: boolean;
}

export const DEFAULT_CANARY_MAX_AGE_DAYS = 7;

const CANARY_SECRET: SecretName = 'rotation-canary';

const FIXED_POLICIES: readonly SecretPolicy[] = [
  { name: 'github-token', provider: 'manual', maxAgeDays: 90, actAtDays: 76 },
  { name: 'github-token-infra-branches', provider: 'manual', maxAgeDays: 90, actAtDays: 76, mayBeAbsent: true },
  { name: 'github-keg-cli-token', provider: 'manual', maxAgeDays: 90, actAtDays: 76, mayBeAbsent: true },
  { name: 'claude-oauth-token', provider: 'manual', maxAgeDays: 365, actAtDays: 351 },
  { name: 'telegram-bot-token', provider: 'manual', maxAgeDays: 365, actAtDays: 351 },
  { name: 'anthropic-overflow-key', provider: 'manual', maxAgeDays: 365, actAtDays: 351, mayBeAbsent: true },
  { name: 'openrouter-overflow-key', provider: 'manual', maxAgeDays: 365, actAtDays: 351, mayBeAbsent: true },
  { name: 'keg-minter-token', provider: 'manual', maxAgeDays: 365, actAtDays: 351 },
];

export function secretPolicies(canaryMaxAgeDays: number): readonly SecretPolicy[] {
  const canary: SecretPolicy = { name: CANARY_SECRET, provider: 'random', maxAgeDays: canaryMaxAgeDays, actAtDays: canaryMaxAgeDays };
  return [canary, ...FIXED_POLICIES];
}

export const SECRET_POLICIES: readonly SecretPolicy[] = secretPolicies(DEFAULT_CANARY_MAX_AGE_DAYS);

const DAY_MS = 24 * 60 * 60 * 1000;

export function secretAgeDays(updatedTime: string, now: Date): number | undefined {
  const written = Date.parse(updatedTime);
  if (Number.isNaN(written)) return undefined;
  return (now.getTime() - written) / DAY_MS;
}

import type { SecretName } from '../secrets.js';

/**
 * How each Bullpen secret is kept fresh (Task B11).
 * - `random`: Bullpen generates the value itself (the rotation canary).
 * - `keg`: a Keg service credential Bullpen mints and revokes.
 * - `manual`: Kevin rotates it; Bullpen only reminds.
 */
export interface SecretPolicy {
  name: SecretName;
  provider: 'keg' | 'random' | 'manual';
  maxAgeDays: number;
  actAtDays: number;
}

export const SECRET_POLICIES: readonly SecretPolicy[] = [
  { name: 'rotation-canary', provider: 'random', maxAgeDays: 7, actAtDays: 7 },
  { name: 'keg-token-overpour', provider: 'keg', maxAgeDays: 90, actAtDays: 75 },
  { name: 'github-token', provider: 'manual', maxAgeDays: 90, actAtDays: 76 },
  { name: 'claude-oauth-token', provider: 'manual', maxAgeDays: 365, actAtDays: 351 },
  { name: 'telegram-bot-token', provider: 'manual', maxAgeDays: 365, actAtDays: 351 },
  { name: 'anthropic-overflow-key', provider: 'manual', maxAgeDays: 365, actAtDays: 351 },
];

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole and fractional days since `updatedTime`; undefined when the timestamp does not parse. */
export function secretAgeDays(updatedTime: string, now: Date): number | undefined {
  const written = Date.parse(updatedTime);
  if (Number.isNaN(written)) return undefined;
  return (now.getTime() - written) / DAY_MS;
}

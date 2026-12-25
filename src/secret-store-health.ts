/**
 * BULLPEN-217: what a health check of the secret store says. Never a secret, a token or the store's own response text.
 * `up`: answers and can serve secrets; `sealed`, `not_initialized` and `error`: answers but cannot; `no_answer`: a
 * network failure or a timeout.
 */
export type SecretStoreState = 'up' | 'sealed' | 'not_initialized' | 'error' | 'no_answer';

export interface SecretStoreHealth {
  /** True only for state `up`. */
  reachable: boolean;
  state: SecretStoreState;
  checkedAt: string;
  /** The last time the store answered Bullpen usably (this check or any secret read); null: not since Bullpen started. */
  lastReachedAt: string | null;
}

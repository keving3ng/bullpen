export type SecretStoreState = 'up' | 'sealed' | 'not_initialized' | 'error' | 'no_answer';

export interface SecretStoreHealth {
  reachable: boolean;
  state: SecretStoreState;
  checkedAt: string;
  lastReachedAt: string | null;
}

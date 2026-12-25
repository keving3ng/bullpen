import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { defineTool } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

/** BULLPEN-217: read-only health of the secret store. The check logs in to nothing and reads no secret. */
export function buildSecretStoreStatusTool(deps: LeonToolDeps): SdkMcpToolDefinition {
  return defineTool(
    deps,
    'secret_store_status',
    'Check now whether the secret store (the vault) is up: reachable (true or false), state (up, sealed, not_initialized, error, no_answer), checkedAt, and lastReachedAt, the last time it answered Bullpen (null: not since Bullpen started). Read-only; it never reads or returns a secret, and it does not test whether one credential is valid. Use it when a run failed with vault_unavailable or Kevin asks whether the vault is back. Bullpen itself moves tickets that failed only because the vault was down back to Ready.',
    {},
    async () => JSON.stringify(await deps.secretStoreHealth()),
  );
}

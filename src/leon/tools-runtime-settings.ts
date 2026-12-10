import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { runtimePartsTable } from '../runtime-parts.js';
import { defineTool } from './tool-kit.js';
import type { LeonToolDeps } from './tool-kit.js';

/**
 * runtime_settings (BULLPEN-145, only with BULLPEN_RUNTIME_SETTINGS=on): read-only. Returns the model, fast mode and
 * effort each part of Bullpen runs with, from the constants the code itself uses (src/runtime-parts.ts).
 */
export function buildRuntimeSettingsTools(deps: LeonToolDeps): SdkMcpToolDefinition[] {
  const runtimeSettings = defineTool(
    deps,
    'runtime_settings',
    'Read-only. Which Claude model, fast mode and effort each part of Bullpen runs with (Leon, coordinators, the self-deploy reviewer, Tess, the audit, blog drafts, the live check). Use it to tell Kevin whether fast mode is on. Nothing here can be changed from chat.',
    {},
    async () => JSON.stringify(runtimePartsTable()),
  );
  return [runtimeSettings];
}

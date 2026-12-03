import { join } from 'node:path';

const CLAUDE_CONFIG_DIR_NAME = '.claude';
/** The only Claude credentials the reviewer may use; whichever the coordinator has. */
const CLAUDE_CREDENTIAL_KEYS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'] as const;

/**
 * The reviewer's whole environment: PATH, a throwaway HOME and Claude config dir, and the Claude
 * credential. Nothing else: no GitHub token or git credential config, no KEG_*, no memory paths.
 */
export function buildReviewerEnv(processEnv: NodeJS.ProcessEnv, dir: string): Record<string, string> {
  const env: Record<string, string> = { HOME: dir, CLAUDE_CONFIG_DIR: join(dir, CLAUDE_CONFIG_DIR_NAME) };
  const path = processEnv['PATH'];
  if (path !== undefined) env['PATH'] = path;
  for (const key of CLAUDE_CREDENTIAL_KEYS) {
    const value = processEnv[key];
    if (value !== undefined && value !== '') env[key] = value;
  }
  return env;
}

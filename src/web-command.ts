/**
 * Kevin's `/web`: replies with the web UI's address. Since BULLPEN-89 the page is open on the home network
 * and Tailscale with no login, so the reply carries no token. Exact text only; built here in code, never by Leon.
 */

const WEB_COMMAND = '/web';
const WEB_NEAR_MISS_PATTERN = /^\s*\/web(\s|$)/i;
export const WEB_SYNTAX_REPLY = 'Use exactly /web.';

export interface WebCommandDeps {
  /** Origin of BULLPEN_PUBLIC_URL. */
  publicUrl: string;
}

/** The reply to `/web`, the syntax reply to a near miss, or undefined when `text` is not a web command. */
export function handleWebCommand(text: string, deps: WebCommandDeps): string | undefined {
  if (text === WEB_COMMAND) return `Bullpen is at ${deps.publicUrl}`;
  if (WEB_NEAR_MISS_PATTERN.test(text)) return WEB_SYNTAX_REPLY;
  return undefined;
}

import type { DatabaseSync } from 'node:sqlite';
import { issueLoginToken } from './web/sessions.js';

/**
 * Kevin's `/web`: replies with a one-time login link to the web UI. Exact text only; the reply is built
 * here in code, never by Leon. The owner gate already limits callers to Kevin.
 */

const WEB_COMMAND = '/web';
const WEB_NEAR_MISS_PATTERN = /^\s*\/web(\s|$)/i;
export const WEB_SYNTAX_REPLY = 'Use exactly /web.';
const LOGIN_PATH = '/login?t=';
const LOGIN_VALID_MINUTES = 10;

export interface WebCommandDeps {
  /** Origin of BULLPEN_PUBLIC_URL. */
  publicUrl: string;
  now(): Date;
}

function loginReply(db: DatabaseSync, deps: WebCommandDeps): string {
  const token = issueLoginToken(db, deps.now());
  return `Open ${deps.publicUrl}${LOGIN_PATH}${token} within ${LOGIN_VALID_MINUTES} minutes.`;
}

/** The reply to `/web`, the syntax reply to a near miss, or undefined when `text` is not a web command. */
export function handleWebCommand(db: DatabaseSync, text: string, deps: WebCommandDeps): string | undefined {
  if (text === WEB_COMMAND) return loginReply(db, deps);
  if (WEB_NEAR_MISS_PATTERN.test(text)) return WEB_SYNTAX_REPLY;
  return undefined;
}

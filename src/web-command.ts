import type { DatabaseSync } from 'node:sqlite';
import { issueLoginToken } from './web/sessions.js';

/**
 * Kevin's `/web`: replies with the web UI's address and a one-time link that signs in for the chat. Since
 * BULLPEN-89 the page is open on the home network and Tailscale with no login, but Kevin's chat with Leon stays
 * behind one (Kevin's directive #23), so the link is still needed to see it. Exact text only; the reply is built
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

function webReply(db: DatabaseSync, deps: WebCommandDeps): string {
  const token = issueLoginToken(db, deps.now());
  return `Bullpen is at ${deps.publicUrl}\nTo see the chat there too, open ${deps.publicUrl}${LOGIN_PATH}${token} within ${LOGIN_VALID_MINUTES} minutes.`;
}

/** Saved in `notices.text` in place of the reply, so the login token never reaches the database or Leon. */
export const WEB_LOGIN_STORED_TEXT = '[web address and chat login link sent]';
const LOGIN_LINK_PATTERN = /\/login\?t=[0-9a-f]{64}/;

/** True when a command reply carries a login link, whatever produced it. */
export function carriesLoginLink(reply: string): boolean {
  return LOGIN_LINK_PATTERN.test(reply);
}

/** The reply to `/web`, the syntax reply to a near miss, or undefined when `text` is not a web command. */
export function handleWebCommand(db: DatabaseSync, text: string, deps: WebCommandDeps): string | undefined {
  if (text === WEB_COMMAND) return webReply(db, deps);
  if (WEB_NEAR_MISS_PATTERN.test(text)) return WEB_SYNTAX_REPLY;
  return undefined;
}

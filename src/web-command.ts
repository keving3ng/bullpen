import type { DatabaseSync } from 'node:sqlite';
import { issueLoginToken } from './web/sessions.js';

const WEB_COMMAND = '/web';
const WEB_NEAR_MISS_PATTERN = /^\s*\/web(\s|$)/i;
export const WEB_SYNTAX_REPLY = 'Use exactly /web.';
const LOGIN_PATH = '/login?t=';
const LOGIN_VALID_MINUTES = 10;

export interface WebCommandDeps {
  publicUrl: string;
  now(): Date;
}

function webReply(db: DatabaseSync, deps: WebCommandDeps): string {
  const token = issueLoginToken(db, deps.now());
  return `Bullpen is at ${deps.publicUrl}\nTo see the chat there too, open ${deps.publicUrl}${LOGIN_PATH}${token} within ${LOGIN_VALID_MINUTES} minutes.`;
}

export const WEB_LOGIN_STORED_TEXT = '[web address and chat login link sent]';
const LOGIN_LINK_PATTERN = /\/login\?t=[0-9a-f]{64}/;

export function carriesLoginLink(reply: string): boolean {
  return LOGIN_LINK_PATTERN.test(reply);
}

export function handleWebCommand(db: DatabaseSync, text: string, deps: WebCommandDeps): string | undefined {
  if (text === WEB_COMMAND) return webReply(db, deps);
  if (WEB_NEAR_MISS_PATTERN.test(text)) return WEB_SYNTAX_REPLY;
  return undefined;
}

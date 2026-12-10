import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from './store/events.js';
import { listPushMutes, mutePushes, unmutePushes } from './store/push-mutes.js';
import type { Redactor } from './store/redact.js';

/**
 * Kevin's `/mute-pushes <project>`, `/unmute-pushes <project>` and `/mute-pushes` (BULLPEN-123): mutes or restores the
 * "someone outside Bullpen pushed" alert for one project, or lists what is muted. Exact text only.
 */

const PROJECT_SOURCE = '[a-z0-9][a-z0-9._-]{0,63}';
const MUTE_PATTERN = new RegExp(`^/mute-pushes (${PROJECT_SOURCE})$`);
const UNMUTE_PATTERN = new RegExp(`^/unmute-pushes (${PROJECT_SOURCE})$`);
const LIST_PATTERN = /^\/mute-pushes$/;
export const PUSH_MUTE_COMMAND_WORDS: readonly string[] = ['mute-pushes', 'unmute-pushes'];
export const PUSH_MUTE_SYNTAX_REPLY = 'Use exactly /mute-pushes <project>, /unmute-pushes <project> or /mute-pushes to list, for example /mute-pushes kegclaude.';
const KEVIN_ACTOR = 'kevin';
const MUTE_NOTE = 'Pushes are still recorded and counted in the weekly digest; a push that changes an instruction file (CLAUDE.md, AGENTS.md, .claude, .github) still alerts.';

function listReply(db: DatabaseSync): string {
  const muted = listPushMutes(db);
  return muted.length === 0 ? 'No project has its outside-push alert muted.' : `Outside-push alerts are muted for: ${muted.join(', ')}.`;
}

function logChange(db: DatabaseSync, redactor: Redactor, project: string, change: 'mute' | 'unmute'): void {
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'warn', project, payload: { stage: 'push_mute_changed', change, project } });
}

/** The reply to an exact mute command, or undefined when `text` is not one. */
export function handlePushMuteCommand(db: DatabaseSync, redactor: Redactor, text: string, now: Date): string | undefined {
  const mute = MUTE_PATTERN.exec(text)?.[1];
  if (mute !== undefined) {
    if (!mutePushes(db, mute, KEVIN_ACTOR, now)) return `${mute} was already muted. Nothing changed.`;
    logChange(db, redactor, mute, 'mute');
    return `Outside-push alerts for ${mute} are muted. ${MUTE_NOTE} Reply /unmute-pushes ${mute} to undo.`;
  }
  const unmute = UNMUTE_PATTERN.exec(text)?.[1];
  if (unmute !== undefined) {
    if (!unmutePushes(db, unmute)) return `${unmute} was not muted. Nothing changed.`;
    logChange(db, redactor, unmute, 'unmute');
    return `Outside-push alerts for ${unmute} are on again.`;
  }
  return LIST_PATTERN.test(text) ? listReply(db) : undefined;
}

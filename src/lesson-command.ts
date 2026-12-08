import type { DatabaseSync } from 'node:sqlite';
import { decideLesson, listActiveLessons } from './lessons.js';
import type { LessonAction } from './lessons.js';
import type { Redactor } from './store/redact.js';

/** BULLPEN-92: Kevin's exact `/lesson keep|drop|undo <id>` and `/lessons`. Anything else starting `/lesson` gets the syntax. */
const DECIDE_PATTERN = /^\/lesson (keep|drop|undo) (\d{1,9})$/;
const LIST_COMMAND = '/lessons';
const NEAR_MISS = /^\s*\/lesson/i;
const SYNTAX_REPLY = 'Use exactly /lesson keep <id>, /lesson drop <id>, /lesson undo <id> or /lessons.';

export function handleLessonCommand(db: DatabaseSync, redactor: Redactor, text: string): string | undefined {
  if (text === LIST_COMMAND) return listActiveLessons(db);
  const match = DECIDE_PATTERN.exec(text);
  if (match !== null) return decideLesson(db, redactor, match[1] as LessonAction, Number(match[2]));
  return NEAR_MISS.test(text) ? SYNTAX_REPLY : undefined;
}

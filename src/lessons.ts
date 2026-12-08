import type { DatabaseSync } from 'node:sqlite';
import { flattenDirectiveText } from './directive-notice.js';
import type { Notice, NotifyResult } from './messaging/notifier.js';
import { lessonButtons } from './messaging/ask-buttons.js';
import { plainMessage, plainRefs } from './messaging/plain-refs.js';
import type { JobRunner } from './scheduler/scheduler.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';
import { listRecentRuns } from './store/runs.js';

/**
 * BULLPEN-92: one-line lessons from Kevin's corrections and repeated run failures. A lesson is drafted (by Leon in
 * Kevin's own typed turn, or by code), offered to Kevin weekly with its full text, and given to a project's
 * coordinators only after his /lesson keep (typed, or a Keep tap). Dropped and undone lessons are final.
 * Stored in Bullpen's database, not in git as the ticket asked: keep and undo take effect without a commit or deploy.
 */

export const MAX_LESSON_CHARS = 200;
export const MAX_LESSONS_PER_BATCH = 5;
export const MAX_ACTIVE_LESSONS = 20;
const MAX_EVIDENCE_CHARS = 200;
const RECENT_RUN_WINDOW = 10;
const ACTOR = 'bullpen';
const BLOCKED_STATUS = 'blocked';
/** Control, bidi, zero-width and other invisible characters, and line separators. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const UNSEEN_ALL = new RegExp(UNSEEN.source, 'gu');

export type LessonSource = 'correction' | 'repeat_failure';
type LessonState = 'draft' | 'offered' | 'active' | 'dropped' | 'undone';

export interface Lesson {
  id: number;
  project: string;
  text: string;
  evidence: string;
  state: LessonState;
}

export interface NewLesson {
  project: string;
  text: string;
  evidence: string;
  source: LessonSource;
}

export type DraftResult = { ok: true; id: number } | { ok: false; reason: string };

function offerText(lesson: Pick<Lesson, 'id' | 'project' | 'text' | 'evidence'>): string {
  return `Lesson #${lesson.id} for ${lesson.project}, not in use yet:\n"${lesson.text}"\nFrom: ${lesson.evidence}\nTap Keep or Drop, or reply /lesson keep ${lesson.id}.`;
}

/** Why this text cannot be a lesson, or undefined. What Kevin reads must be exactly what coordinators get. */
function textProblem(redactor: Redactor, text: string): string | undefined {
  if (UNSEEN.test(text)) return 'a lesson is one line with no control or invisible characters';
  if (text.trim() === '' || text.length > MAX_LESSON_CHARS) return `a lesson is 1 to ${MAX_LESSON_CHARS} characters`;
  const quoted = `"${text}"`;
  // Angle brackets could imitate the coordinator prompt's fences.
  if (/[<>]/.test(text)) return 'a lesson has no angle brackets';
  if (redactor.redact(text) !== text || plainMessage(quoted) !== quoted || flattenDirectiveText(text, MAX_LESSON_CHARS) !== text) {
    return 'Kevin would not see it as written: use plain words, single spaces, no double quotes, file names, paths, hashes or secrets';
  }
  return undefined;
}

function oneLine(redactor: Redactor, text: string, max: number): string {
  return flattenDirectiveText(redactor.redact(text).replace(/\s+/g, ' ').replace(UNSEEN_ALL, ''), max);
}

/** Stores a draft (never active). The same text for the same project is stored once, whatever became of it. */
export function draftLesson(db: DatabaseSync, redactor: Redactor, lesson: NewLesson): DraftResult {
  const problem = textProblem(redactor, lesson.text);
  if (problem !== undefined) return { ok: false, reason: problem };
  const evidence = oneLine(redactor, lesson.evidence, MAX_EVIDENCE_CHARS);
  const inserted = db
    .prepare("INSERT OR IGNORE INTO lessons (project, text, evidence, source, state, created_at) VALUES (?, ?, ?, ?, 'draft', ?)")
    .run(lesson.project, lesson.text, evidence, lesson.source, new Date().toISOString());
  if (Number(inserted.changes) === 0) return { ok: false, reason: 'this lesson was already drafted for this project' };
  const id = Number(inserted.lastInsertRowid);
  appendEvent(db, redactor, { actor: ACTOR, kind: 'lesson', project: lesson.project, payload: { id, action: 'draft', source: lesson.source } });
  return { ok: true, id };
}

function toLesson(row: Record<string, unknown>): Lesson {
  return {
    id: Number(row['id']),
    project: String(row['project']),
    text: String(row['text']),
    evidence: String(row['evidence']),
    state: String(row['state']) as LessonState,
  };
}

function lessonsInState(db: DatabaseSync, state: LessonState): Lesson[] {
  return db.prepare('SELECT * FROM lessons WHERE state = ? ORDER BY id').all(state).map(toLesson);
}

/** The lessons a coordinator of this project is given: approved ones only. */
export function activeLessonTexts(db: DatabaseSync, project: string): string[] {
  return lessonsInState(db, 'active').filter((lesson) => lesson.project === project).map((lesson) => lesson.text);
}

export type LessonAction = 'keep' | 'drop' | 'undo';

const TRANSITIONS: Record<LessonAction, { from: readonly LessonState[]; to: LessonState; reply: string }> = {
  // Only an offered lesson can be kept: Kevin has then been shown its full text.
  keep: { from: ['offered'], to: 'active', reply: 'is kept' },
  drop: { from: ['draft', 'offered'], to: 'dropped', reply: 'is dropped' },
  undo: { from: ['active'], to: 'undone', reply: 'is undone: no new run gets it' },
};

/** Kevin's decision on a lesson (only owner-commands.ts calls this). Returns the reply to send him. */
export function decideLesson(db: DatabaseSync, redactor: Redactor, action: LessonAction, id: number): string {
  const row = db.prepare('SELECT * FROM lessons WHERE id = ?').get(id);
  if (row === undefined) return `No lesson #${id}.`;
  const lesson = toLesson(row);
  const move = TRANSITIONS[action];
  if (!move.from.includes(lesson.state)) return `Lesson #${id} is ${lesson.state}; nothing changed.`;
  if (action === 'keep' && lessonsInState(db, 'active').length >= MAX_ACTIVE_LESSONS) {
    return `${MAX_ACTIVE_LESSONS} lessons are already in use. Undo one first (see /lessons).`;
  }
  db.prepare('UPDATE lessons SET state = ? WHERE id = ?').run(move.to, id);
  appendEvent(db, redactor, { actor: 'kevin', kind: 'lesson', project: lesson.project, payload: { id, action } });
  const undo = action === 'keep' ? ` Reply /lesson undo ${id} to stop it.` : '';
  return `Lesson #${id} ${move.reply}.${undo}`;
}

export function listActiveLessons(db: DatabaseSync): string {
  const active = lessonsInState(db, 'active');
  if (active.length === 0) return 'No lessons are in use.';
  const lines = active.map((lesson) => `#${lesson.id} ${lesson.project}: "${lesson.text}"`);
  return `Lessons in use (/lesson undo <id> to stop one):\n${lines.join('\n')}`;
}

export interface LessonBatchDeps {
  db: DatabaseSync;
  notifier: { notify: (notice: Notice) => Promise<NotifyResult> };
}

/** The weekly job: the oldest drafts, one message each. A failed send leaves the rest as drafts for next week. */
export function createLessonBatchRunner(deps: LessonBatchDeps): JobRunner {
  return async () => {
    const batch = lessonsInState(deps.db, 'draft').slice(0, MAX_LESSONS_PER_BATCH);
    for (const lesson of batch) {
      await deps.notifier.notify({ kind: 'approval_request', text: offerText(lesson), buttons: lessonButtons(lesson.id) });
      deps.db.prepare("UPDATE lessons SET state = 'offered' WHERE id = ? AND state = 'draft'").run(lesson.id);
    }
    return batch.length === 0 ? 'skipped' : 'ok';
  };
}

/** The part of a blocker reason that is compared and quoted: its first line, without ids, numbers, paths or details. */
function failureSignature(reason: string): string {
  const firstLine = reason.split('\n')[0] ?? '';
  return plainRefs(firstLine)
    .replace(/\b[A-Z]+-\d+\b/g, 'a ticket')
    .replace(/\d+/g, 'N')
    .replace(/"/g, "'")
    .replace(/[<>]/g, ' ')
    .replace(UNSEEN_ALL, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Drafts a lesson when a project's newest run was blocked the same way as an earlier recent run of another or the
 * same ticket. The reason is coordinator-written (untrusted): it only becomes a draft Kevin reads in full.
 */
export function noteRepeatedFailure(db: DatabaseSync, redactor: Redactor, project: string): void {
  const [latest, ...earlier] = listRecentRuns(db, { project, limit: RECENT_RUN_WINDOW });
  if (latest?.status !== BLOCKED_STATUS || latest.reason === undefined) return;
  const signature = failureSignature(latest.reason);
  if (signature === '') return;
  const twin = earlier.find((run) => run.status === BLOCKED_STATUS && run.reason !== undefined && failureSignature(run.reason) === signature);
  if (twin === undefined) return;
  const lead = 'Two runs stopped the same way, so check for it early: ';
  const text = `${lead}${flattenDirectiveText(redactor.redact(signature), MAX_LESSON_CHARS - lead.length)}`;
  const evidence = `blocked runs of ${twin.ticket} and ${latest.ticket}`;
  const drafted = draftLesson(db, redactor, { project, text, evidence, source: 'repeat_failure' });
  if (!drafted.ok) appendEvent(db, redactor, { actor: ACTOR, kind: 'lesson', project, payload: { action: 'not_drafted', reason: drafted.reason } });
}

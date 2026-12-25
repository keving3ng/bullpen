import type { DatabaseSync } from 'node:sqlite';
import { sandboxOf } from '../config.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import {
  checkLesson, DAY_MS, doubtsAbout, evidenceIds, holdsSecret, LESSON_EVIDENCE_DAYS, LESSON_LIFETIME_DAYS, LESSON_MIN_PROJECTS, lessonNotes, lessonsFor,
  listLessons, MAX_LESSONS_PER_PROJECT, normalisedLesson, QUOTE_SEPARATOR, readLesson,
} from './store.js';
import type { Lesson, LessonProject, LessonScope } from './store.js';

const KEVIN_ACTOR = 'kevin';
const MAX_GUIDANCE_CHARS = 300;
const MAX_QUOTE_CHARS = 300;
const MAX_SHOWN = 10;
const COPIED_WORDS = 4;
const COMMAND = /^\s*\/lessons?\b/i;
const LIST = /^\/lessons$/;
const SHOW = /^\/lesson (\d{1,9})$/;
const DROP = /^\/lesson (\d{1,9}) drop$/;
const USE = /^\/lesson (\d{1,9}) use (?:for ([a-z0-9][a-z0-9._-]*(?:, ?[a-z0-9][a-z0-9._-]*)*): ?)?(\S[\s\S]*)$/;
export const LESSON_SYNTAX_REPLY = 'Use exactly /lessons, /lesson <number>, /lesson <number> use <your words>, /lesson <number> use for <project, project or all>: <your words>, or /lesson <number> drop.';

export interface LessonCommandDeps {
  projects: readonly LessonProject[];
  now: () => Date;
}

function safe(redactor: Redactor, text: string): string {
  const shown = redactor.redact(text);
  if (holdsSecret(shown)) return '(hidden: it looks like it holds a secret)';
  return shown.length <= MAX_QUOTE_CHARS ? shown : `${shown.slice(0, MAX_QUOTE_CHARS)}…`;
}

function scopeWords(scope: LessonScope, sandbox: Lesson['sandbox']): string {
  if (scope !== 'all') return scope.join(', ');
  return sandbox === 'coord' ? 'all normal projects' : `all ${sandbox} projects`;
}

function statusLine(lesson: Lesson): string {
  const until = (lesson.expiresAt ?? '').slice(0, 10);
  if (lesson.state === 'active') return `In use for ${scopeWords(lesson.scope, lesson.sandbox)} until ${until}: "${lesson.guidance ?? ''}"`;
  if (lesson.state === 'expired') return `Ended on ${until}, no longer used: "${lesson.guidance ?? ''}"`;
  return lesson.state === 'dropped' ? 'Dropped, not used.' : 'Not used yet.';
}

function group(title: string, lines: readonly string[]): string[] {
  if (lines.length === 0) return [];
  const more = lines.length > MAX_SHOWN ? [`and ${lines.length - MAX_SHOWN} more`] : [];
  return [[title, ...lines.slice(-MAX_SHOWN), ...more].join('\n')];
}

function listReply(db: DatabaseSync, redactor: Redactor, deps: LessonCommandDeps): string {
  const now = deps.now();
  const lessons = listLessons(db, now);
  const proposed = lessons.filter((lesson) => lesson.state === 'proposed');
  const ready = proposed.filter((lesson) => checkLesson(db, lesson, deps.projects, now).verified);
  const watching = proposed.length - ready.length;
  const doubted = (lesson: Lesson): string => (doubtsAbout(db, lesson.id, now).length === 0 ? '' : ' (a run says it is outdated)');
  const parts = [
    ...group('In use:', lessons.filter((lesson) => lesson.state === 'active').map((lesson) => `${lesson.id}. ${lesson.guidance ?? ''} [${scopeWords(lesson.scope, lesson.sandbox)}, until ${(lesson.expiresAt ?? '').slice(0, 10)}]${doubted(lesson)}`)),
    ...group('Waiting for your words:', ready.map((lesson) => `${lesson.id}. ${safe(redactor, lesson.summary)}`)),
    ...group('Ended:', lessons.filter((lesson) => lesson.state === 'expired').map((lesson) => `${lesson.id}. ${lesson.guidance ?? ''}`)),
    ...(watching === 0 ? [] : [`${watching} more seen in too few projects lately.`]),
  ];
  return parts.length === 0 ? 'No lessons yet.' : [...parts, 'Send /lesson <number> for the evidence.'].join('\n\n');
}

function showReply(db: DatabaseSync, redactor: Redactor, deps: LessonCommandDeps, lesson: Lesson): string {
  const now = deps.now();
  const check = checkLesson(db, lesson, deps.projects, now);
  const notes = lessonNotes(db, lesson.id).map((note) => (note.area === 'shared' ? `shared notes, ${note.name}` : `${note.project} notes, ${note.name}`));
  const verdict = check.verified
    ? `Checked: reported by ${check.projects.length} projects in the last ${LESSON_EVIDENCE_DAYS} days.`
    : `Not checked: it needs reports from ${LESSON_MIN_PROJECTS} projects in the last ${LESSON_EVIDENCE_DAYS} days and has ${check.projects.length}.`;
  const doubts = doubtsAbout(db, lesson.id, now);
  return [
    `Lesson ${lesson.id}, as the audit model put it: ${safe(redactor, lesson.summary)}`,
    statusLine(lesson),
    verdict,
    ...group('What runs reported:', check.evidence.map((item) => `- ${item.project} ${item.ticket}, ${item.at.slice(0, 10)}: ${safe(redactor, item.quote)}`)),
    ...(notes.length === 0 ? [] : [`Also in ${notes.join('; ')}.`]),
    ...group('Runs that question it:', doubts.map((item) => `- ${item.project} ${item.ticket}: ${safe(redactor, item.quote)}`)),
    `To use or correct it: /lesson ${lesson.id} use <your words>. To stop it: /lesson ${lesson.id} drop.`,
  ].join('\n\n');
}

function copiesModelText(lesson: Lesson, guidance: string, quotes: readonly string[]): boolean {
  const typed = normalisedLesson(guidance);
  return [lesson.summary, ...quotes.flatMap((quote) => quote.split(QUOTE_SEPARATOR))].map(normalisedLesson)
    .some((text) => text.includes(typed) || (text.split(' ').length >= COPIED_WORDS && typed.includes(text)));
}

function requestedScope(raw: string | undefined, lesson: Lesson, evidenceProjects: string[]): LessonScope {
  if (raw === 'all') return 'all';
  if (raw !== undefined) return [...new Set(raw.split(',').map((name) => name.trim()))].sort();
  return lesson.state === 'active' ? lesson.scope : evidenceProjects;
}

function scopeProblem(db: DatabaseSync, deps: LessonCommandDeps, lesson: Lesson, scope: LessonScope): string | undefined {
  const side = deps.projects.filter((project) => sandboxOf(project) === lesson.sandbox);
  const outside = scope === 'all' ? undefined : scope.find((name) => !side.some((project) => project.name === name));
  if (outside !== undefined) return `${outside} is not a project this lesson may reach: notes never cross between normal, guarded and prototype projects.`;
  const targets = scope === 'all' ? side : side.filter((project) => scope.includes(project.name));
  const full = targets.find((project) => lessonsFor(db, project, deps.now()).filter((other) => other.id !== lesson.id).length >= MAX_LESSONS_PER_PROJECT);
  return full === undefined ? undefined : `${full.name} already has ${MAX_LESSONS_PER_PROJECT} lessons. Drop one first.`;
}

function useLesson(db: DatabaseSync, redactor: Redactor, deps: LessonCommandDeps, lesson: Lesson, rawScope: string | undefined, words: string): string {
  const now = deps.now();
  const guidance = words.replace(/\s+/g, ' ').trim();
  const check = checkLesson(db, lesson, deps.projects, now);
  const nothing = 'Nothing changed.';
  if (lesson.state !== 'active' && !check.verified) {
    return `Lesson ${lesson.id} is not proven: only ${check.projects.length} of the ${LESSON_MIN_PROJECTS} projects it needs reported it in the last ${LESSON_EVIDENCE_DAYS} days. ${nothing}`;
  }
  if (guidance.length > MAX_GUIDANCE_CHARS) return `Keep it to ${MAX_GUIDANCE_CHARS} characters; that was ${guidance.length}. ${nothing}`;
  if (normalisedLesson(guidance) === '') return LESSON_SYNTAX_REPLY;
  if (redactor.redact(guidance) !== guidance || holdsSecret(guidance)) return `That looks like it holds a secret. ${nothing}`;
  if (copiesModelText(lesson, guidance, check.evidence.map((item) => item.quote))) return `That repeats text a model wrote. Say it in your own words. ${nothing}`;
  const scope = requestedScope(rawScope, lesson, check.projects);
  const problem = scopeProblem(db, deps, lesson, scope);
  if (problem !== undefined) return `${problem} ${nothing}`;
  const expiresAt = new Date(now.getTime() + LESSON_LIFETIME_DAYS * DAY_MS).toISOString();
  db.prepare("UPDATE lessons SET state = 'active', guidance = ?, scope = ?, expires_at = ? WHERE id = ?")
    .run(guidance, scope === 'all' ? 'all' : JSON.stringify(scope), expiresAt, lesson.id);
  appendEvent(db, redactor, {
    actor: KEVIN_ACTOR, kind: 'lesson',
    payload: { change: lesson.state === 'active' ? 'corrected' : 'promoted', lesson: lesson.id, guidance, previous: lesson.guidance ?? null, scope, expiresAt, evidence: evidenceIds(db, lesson.id) },
  });
  return `Lesson ${lesson.id} is in use for ${scopeWords(scope, lesson.sandbox)} until ${expiresAt.slice(0, 10)}, from the next run on: "${guidance}" Send /lesson ${lesson.id} drop to stop it.`;
}

function dropLesson(db: DatabaseSync, redactor: Redactor, lesson: Lesson): string {
  if (lesson.state === 'dropped') return `Lesson ${lesson.id} was already dropped. Nothing changed.`;
  db.prepare("UPDATE lessons SET state = 'dropped' WHERE id = ?").run(lesson.id);
  appendEvent(db, redactor, { actor: KEVIN_ACTOR, kind: 'lesson', payload: { change: 'dropped', lesson: lesson.id, previous: lesson.guidance ?? null } });
  return `Lesson ${lesson.id} is dropped: no new run gets it. A run already going keeps what it was told.`;
}

export function handleLessonCommand(db: DatabaseSync, redactor: Redactor, text: string, deps: LessonCommandDeps): string | undefined {
  if (!COMMAND.test(text)) return undefined;
  if (LIST.test(text)) return listReply(db, redactor, deps);
  const use = USE.exec(text);
  const drop = DROP.exec(text);
  const digits = (use ?? drop ?? SHOW.exec(text))?.[1];
  if (digits === undefined) return LESSON_SYNTAX_REPLY;
  const lesson = readLesson(db, Number(digits), deps.now());
  if (lesson === undefined) return `No lesson ${digits}.`;
  if (use !== null) return useLesson(db, redactor, deps, lesson, use[2], use[3] ?? '');
  return drop === null ? showReply(db, redactor, deps, lesson) : dropLesson(db, redactor, lesson);
}

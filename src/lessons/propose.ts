import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { sandboxOf } from '../config.js';
import type { Sandbox } from '../config.js';
import type { MemoryReader } from '../leon/tools-memory.js';
import { errorMessage } from '../errors.js';
import { MEMORY_NAME_PATTERN } from '../memory/areas.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';
import { fenceUntrusted } from '../untrusted.js';
import { checkLesson, DAY_MS, doubtsAbout, evidenceIds, holdsSecret, LESSON_MIN_PROJECTS, listLessons, normalisedLesson, readLesson, readRetro } from './store.js';
import type { Lesson, LessonNote, LessonProject } from './store.js';

export const MAX_PROPOSED_LESSONS = 10;
const MAX_SUMMARY_CHARS = 200;
const MAX_RETROS = 10;
const MAX_NOTES = 5;
const KNOWN_LESSONS_IN_PROMPT = 60;
const EXPIRING_SOON_DAYS = 14;
const AUDIT_ACTOR = 'audit';

const NOTE_SCHEMA = z.object({
  area: z.enum(['project', 'shared']),
  project: z.string().min(1).optional().describe('Bullpen project name; only with area project'),
  name: z.string().regex(MEMORY_NAME_PATTERN),
});

export const LESSON_PROPOSAL_SCHEMA = z.object({
  lesson_id: z.number().int().positive().optional().describe('The id of a known lesson (from the list in your prompt) when this is the same lesson; omit for a new one'),
  summary: z.string().trim().min(1).max(MAX_SUMMARY_CHARS).describe('The repeated problem in one plain sentence, for Kevin. No secrets.'),
  retro_events: z.array(z.number().int().positive()).min(1).max(MAX_RETROS).describe('Ids of retro events you read with audit_events that report this problem'),
  notes: z.array(NOTE_SCHEMA).max(MAX_NOTES).optional().describe('Memory files you read that mention the same problem'),
});

export type LessonProposal = z.output<typeof LESSON_PROPOSAL_SCHEMA>;

export const LESSON_AUDIT_RULE = `- Lessons: when "retro" events report the same underlying problem, and it could help coordinators of more than one project, submit it under lessons with the retro event ids and any memory file that mentions it. Bullpen offers it to Kevin once ${LESSON_MIN_PROJECTS} projects reported it; a problem seen in one project so far is worth submitting too, and is kept until another reports it. Known lessons are listed in your prompt: give lesson_id when it is the same one. Never mix projects of different sandboxes; such a lesson is refused.`;

export interface ProposeDeps {
  db: DatabaseSync;
  redactor: Redactor;
  projects: readonly LessonProject[];
  memory?: MemoryReader;
  eventsRead: ReadonlySet<number>;
  now: Date;
}

export function knownLessonsNote(db: DatabaseSync, projects: readonly LessonProject[], now: Date): string {
  const apart = projects.filter((project) => sandboxOf(project) !== 'coord').map((project) => `${project.name} (${sandboxOf(project)})`);
  const boundary = apart.length === 0 ? '' : `\nProjects whose lessons stay apart from the rest: ${apart.join(', ')}. Every other project is in the coord sandbox.`;
  const known = listLessons(db, now).slice(-KNOWN_LESSONS_IN_PROMPT).map(({ id, sandbox, state, summary }) => ({ lesson_id: id, sandbox, state, summary }));
  if (known.length === 0) return `No known lessons yet.${boundary}`;
  return `Known lessons:\n${fenceUntrusted('events', JSON.stringify(known))}${boundary}`;
}

function sandboxOfEvidence(deps: ProposeDeps, proposal: LessonProposal): Sandbox {
  const sandboxes = new Set<Sandbox>();
  for (const id of proposal.retro_events) {
    if (!deps.eventsRead.has(id)) throw new Error(`event ${id} was not read by this audit`);
    const retro = readRetro(deps.db, id);
    if (retro === undefined) throw new Error(`event ${id} is not a retro`);
    const project = deps.projects.find((candidate) => candidate.name === retro.project);
    if (project === undefined) throw new Error(`event ${id} belongs to no configured project`);
    sandboxes.add(sandboxOf(project));
  }
  const [sandbox, ...others] = sandboxes;
  if (sandbox === undefined || others.length > 0) throw new Error('its evidence crosses the guarded memory boundary');
  return sandbox;
}

function sameLesson(deps: ProposeDeps, proposal: LessonProposal, sandbox: Sandbox, key: string): Lesson | undefined {
  const named = proposal.lesson_id === undefined ? undefined : readLesson(deps.db, proposal.lesson_id, deps.now);
  if (named?.sandbox === sandbox) return named;
  const peers = listLessons(deps.db, deps.now).filter((lesson) => lesson.sandbox === sandbox);
  return peers.find((lesson) => normalisedLesson(lesson.summary) === key)
    ?? peers.find((lesson) => {
      const known = new Set(evidenceIds(deps.db, lesson.id));
      return proposal.retro_events.every((id) => known.has(id));
    });
}

async function existingNotes(deps: ProposeDeps, proposal: LessonProposal, sandbox: Sandbox): Promise<LessonNote[]> {
  const found: LessonNote[] = [];
  for (const note of proposal.notes ?? []) {
    const owner = deps.projects.find((project) => project.name === note.project);
    const sameSide = note.area === 'shared' ? sandbox === 'coord' && note.project === undefined : owner !== undefined && sandboxOf(owner) === sandbox;
    if (!sameSide || deps.memory === undefined) continue;
    const files = await deps.memory.list(note.area, note.project);
    if (files.some((file) => file.name === note.name)) found.push({ area: note.area, project: note.project ?? '', name: note.name });
  }
  return found;
}

async function recordLesson(deps: ProposeDeps, proposal: LessonProposal): Promise<void> {
  const { db } = deps;
  const summary = deps.redactor.redact(proposal.summary).replace(/\s+/g, ' ').trim();
  if (summary !== proposal.summary.replace(/\s+/g, ' ').trim() || holdsSecret(summary)) throw new Error('its text holds something shaped like a secret');
  const key = normalisedLesson(summary);
  if (key === '') throw new Error('its text has no words');
  const sandbox = sandboxOfEvidence(deps, proposal);
  const notes = await existingNotes(deps, proposal, sandbox);
  const id = sameLesson(deps, proposal, sandbox, key)?.id
    ?? Number(db.prepare("INSERT INTO lessons (sandbox, summary, state, scope, proposed_at) VALUES (?, ?, 'proposed', '[]', ?)").run(sandbox, summary, deps.now.toISOString()).lastInsertRowid);
  for (const eventId of proposal.retro_events) db.prepare('INSERT OR IGNORE INTO lesson_evidence (lesson_id, event_id) VALUES (?, ?)').run(id, eventId);
  for (const note of notes) db.prepare('INSERT OR IGNORE INTO lesson_notes (lesson_id, area, project, name) VALUES (?, ?, ?, ?)').run(id, note.area, note.project, note.name);
}

export async function recordLessons(deps: ProposeDeps, proposals: readonly LessonProposal[]): Promise<void> {
  for (const proposal of proposals) {
    try {
      await recordLesson(deps, proposal);
    } catch (error) {
      appendEvent(deps.db, deps.redactor, {
        actor: AUDIT_ACTOR, kind: 'lesson', payload: { change: 'refused', reason: errorMessage(error), retroEvents: proposal.retro_events },
      });
    }
  }
}

export interface LessonReport {
  fresh: number[];
  text: string | undefined;
}

function freshLine(lesson: Lesson, projects: readonly string[]): string {
  if (lesson.sandbox !== 'coord') return `- Lesson ${lesson.id}: about ${lesson.sandbox} projects, so its text stays out of this report. Send /lesson ${lesson.id} to read it.`;
  return `- Lesson ${lesson.id}, seen in ${projects.join(', ')}: ${lesson.summary}`;
}

function doubtLines(db: DatabaseSync, lesson: Lesson, now: Date): string[] {
  const doubts = doubtsAbout(db, lesson.id, now);
  const soon = new Date(now.getTime() + EXPIRING_SOON_DAYS * DAY_MS).toISOString();
  const lines: string[] = [];
  if (doubts.length > 0) lines.push(`- Lesson ${lesson.id} was called into question by ${[...new Set(doubts.map((doubt) => doubt.ticket))].join(', ')}.`);
  if (lesson.expiresAt !== undefined && lesson.expiresAt <= soon) lines.push(`- Lesson ${lesson.id} ends on ${lesson.expiresAt.slice(0, 10)}.`);
  return lines;
}

export function lessonReport(db: DatabaseSync, projects: readonly LessonProject[], now: Date): LessonReport {
  const unreported = new Set(db.prepare("SELECT id FROM lessons WHERE state = 'proposed' AND reported_at IS NULL").all().map((row) => Number(row['id'])));
  const lessons = listLessons(db, now);
  const fresh = lessons.filter((lesson) => unreported.has(lesson.id))
    .map((lesson) => ({ lesson, check: checkLesson(db, lesson, projects, now) }))
    .filter(({ check }) => check.verified);
  const lines = [
    ...fresh.map(({ lesson, check }) => freshLine(lesson, check.projects)),
    ...lessons.filter((lesson) => lesson.state === 'active').flatMap((lesson) => doubtLines(db, lesson, now)),
  ];
  if (lines.length === 0) return { fresh: [], text: undefined };
  const intro = 'Coordinators see none of the text below. A lesson reaches them only in words Kevin types himself: /lesson <number> shows the evidence, /lesson <number> use <your words> starts or corrects it, /lesson <number> drop stops it.';
  return { fresh: fresh.map(({ lesson }) => lesson.id), text: ['## Repeated lessons', '', intro, '', ...lines].join('\n') };
}

export function markLessonsReported(db: DatabaseSync, ids: readonly number[], now: Date): void {
  for (const id of ids) db.prepare('UPDATE lessons SET reported_at = ? WHERE id = ?').run(now.toISOString(), id);
}

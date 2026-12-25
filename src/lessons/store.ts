import type { DatabaseSync } from 'node:sqlite';
import { sandboxOf } from '../config.js';
import type { ProjectConfig, Sandbox } from '../config.js';
import { hasSecretShape } from '../coordinator/live-check.js';
import { carriesToken } from '../store/writeups.js';

export const LESSON_MIN_PROJECTS = 2;
export const LESSON_EVIDENCE_DAYS = 90;
export const LESSON_LIFETIME_DAYS = 60;
export const MAX_LESSONS_PER_PROJECT = 8;
export const QUOTE_SEPARATOR = ' / ';
export const DAY_MS = 86_400_000;

export type LessonState = 'proposed' | 'active' | 'expired' | 'dropped';
export type LessonScope = 'all' | string[];
export type LessonProject = Pick<ProjectConfig, 'name' | 'deniedPaths' | 'prototype'>;

export interface Lesson {
  id: number;
  sandbox: Sandbox;
  summary: string;
  state: LessonState;
  guidance: string | undefined;
  scope: LessonScope;
  expiresAt: string | undefined;
}

export interface LessonEvidence {
  eventId: number;
  at: string;
  project: string;
  ticket: string;
  quote: string;
}

export interface LessonNote {
  area: 'project' | 'shared';
  project: string;
  name: string;
}

export interface LessonCheck {
  verified: boolean;
  projects: string[];
  evidence: LessonEvidence[];
}

function optionalText(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

function scopeOf(raw: unknown): LessonScope {
  if (raw === 'all') return 'all';
  const parsed: unknown = JSON.parse(String(raw));
  if (!Array.isArray(parsed)) throw new Error('stored lesson scope is not a list');
  return parsed.map(String);
}

function toLesson(row: Record<string, unknown>, now: Date): Lesson {
  const expiresAt = optionalText(row['expires_at']);
  const stored = String(row['state']) as Exclude<LessonState, 'expired'>;
  const expired = stored === 'active' && (expiresAt === undefined || expiresAt <= now.toISOString());
  return {
    id: Number(row['id']),
    sandbox: String(row['sandbox']) as Sandbox,
    summary: String(row['summary']),
    state: expired ? 'expired' : stored,
    guidance: optionalText(row['guidance']),
    scope: scopeOf(row['scope']),
    expiresAt,
  };
}

export function listLessons(db: DatabaseSync, now: Date): Lesson[] {
  return db.prepare('SELECT * FROM lessons ORDER BY id').all().map((row) => toLesson(row, now));
}

export function readLesson(db: DatabaseSync, id: number, now: Date): Lesson | undefined {
  const row = db.prepare('SELECT * FROM lessons WHERE id = ?').get(id);
  return row === undefined ? undefined : toLesson(row, now);
}

export function normalisedLesson(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function holdsSecret(text: string): boolean {
  return hasSecretShape(text) || carriesToken(text);
}

function quoteOf(rawPayload: unknown): string {
  const payload: unknown = JSON.parse(String(rawPayload));
  if (typeof payload !== 'object' || payload === null) return '';
  const fields: unknown[] = ['wrongOrMissing', 'repeatedCorrection', 'slowedBy'].map((name) => Reflect.get(payload, name));
  return fields.filter((field) => typeof field === 'string').join(QUOTE_SEPARATOR).replace(/\s+/g, ' ').trim();
}

export function readRetro(db: DatabaseSync, eventId: number): LessonEvidence | undefined {
  const row = db.prepare("SELECT ts, project, ticket, payload FROM events WHERE id = ? AND kind = 'retro'").get(eventId);
  if (row === undefined) return undefined;
  return { eventId, at: String(row['ts']), project: String(row['project'] ?? ''), ticket: String(row['ticket'] ?? ''), quote: quoteOf(row['payload']) };
}

export function evidenceIds(db: DatabaseSync, lessonId: number): number[] {
  return db.prepare('SELECT event_id FROM lesson_evidence WHERE lesson_id = ? ORDER BY event_id').all(lessonId).map((row) => Number(row['event_id']));
}

export function lessonNotes(db: DatabaseSync, lessonId: number): LessonNote[] {
  return db.prepare('SELECT area, project, name FROM lesson_notes WHERE lesson_id = ? ORDER BY area, project, name').all(lessonId).map((row) => ({
    area: row['area'] === 'shared' ? 'shared' : 'project', project: String(row['project']), name: String(row['name']),
  }));
}

export function checkLesson(db: DatabaseSync, lesson: Pick<Lesson, 'id' | 'sandbox'>, projects: readonly LessonProject[], now: Date): LessonCheck {
  const since = new Date(now.getTime() - LESSON_EVIDENCE_DAYS * DAY_MS).toISOString();
  const eligible = new Set(projects.filter((project) => sandboxOf(project) === lesson.sandbox).map((project) => project.name));
  const evidence = evidenceIds(db, lesson.id)
    .map((id) => readRetro(db, id))
    .filter((item) => item !== undefined)
    .filter((item) => item.at >= since && eligible.has(item.project));
  const seen = [...new Set(evidence.map((item) => item.project))].sort();
  return { verified: seen.length >= LESSON_MIN_PROJECTS, projects: seen, evidence };
}

export function lessonsFor(db: DatabaseSync, project: LessonProject, now: Date): Lesson[] {
  const sandbox = sandboxOf(project);
  return listLessons(db, now).filter((lesson) =>
    lesson.state === 'active' && lesson.sandbox === sandbox && (lesson.scope === 'all' || lesson.scope.includes(project.name)));
}

export function doubtsAbout(db: DatabaseSync, lessonId: number, now: Date): LessonEvidence[] {
  const since = new Date(now.getTime() - LESSON_EVIDENCE_DAYS * DAY_MS).toISOString();
  const named = new RegExp(`\\blesson #?${lessonId}\\b`, 'i');
  return db.prepare("SELECT id FROM events WHERE kind = 'retro' AND ts >= ? AND payload LIKE '%lesson%' ORDER BY id").all(since)
    .map((row) => readRetro(db, Number(row['id'])))
    .filter((item) => item !== undefined)
    .filter((item) => named.test(item.quote));
}

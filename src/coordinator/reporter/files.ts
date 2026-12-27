import { z } from 'zod';
import { MAX_AREA_BYTES, MAX_FILE_BYTES, MAX_FILES, MEMORY_NAME_PATTERN } from '../../memory/areas.js';
import type { Redactor } from '../../store/redact.js';
import { MAX_RESULT_BYTES } from '../result.js';

export const WORK_BRANCH = 'bullpen/work';
export const WORK_REF = `refs/heads/${WORK_BRANCH}`;
export const RESULT_FILE = 'result.json';
export const NOTE_AREAS = ['project', 'shared'] as const;
export const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
const BASE64_GROUP_BYTES = 3;
const BASE64_GROUP_CHARS = 4;
const MAX_BUNDLE_CHARS = Math.ceil(MAX_BUNDLE_BYTES / BASE64_GROUP_BYTES) * BASE64_GROUP_CHARS;
const MAX_REPO_CHARS = 2048;
const MAX_PROBLEM_CHARS = 2000;
const REPO_PATTERN = /^(https:\/\/|\/)[^\0\s]+$/;
const REF_PATTERN = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/;

const bundle = z.base64().max(MAX_BUNDLE_CHARS);

const note = z.object({
  area: z.enum(NOTE_AREAS),
  name: z.string().regex(MEMORY_NAME_PATTERN),
  text: z.string().refine((value) => Buffer.byteLength(value) <= MAX_FILE_BYTES, 'note is too large'),
});

function areFitting(notes: readonly z.infer<typeof note>[]): boolean {
  return NOTE_AREAS.every((area) => {
    const inArea = notes.filter((entry) => entry.area === area);
    const bytes = inArea.reduce((total, entry) => total + Buffer.byteLength(entry.text), 0);
    return inArea.length <= MAX_FILES && bytes <= MAX_AREA_BYTES && new Set(inArea.map((entry) => entry.name)).size === inArea.length;
  });
}

const notes = z.array(note).refine(areFitting, 'too many notes, too many note bytes or a repeated name');

export const workspaceSchema = z.object({
  repo: z.string().max(MAX_REPO_CHARS).regex(REPO_PATTERN),
  baseRef: z.string().regex(REF_PATTERN),
  bundle: bundle.optional(),
  notes: notes.optional(),
});

export const filesSchema = z.object({
  result: z.string().refine((value) => Buffer.byteLength(value) <= MAX_RESULT_BYTES, 'result is too large').optional(),
  notes: notes.optional(),
  bundle: bundle.optional(),
  problems: z.array(z.string().max(MAX_PROBLEM_CHARS)).optional(),
});

export type Workspace = z.infer<typeof workspaceSchema>;
export type Note = z.infer<typeof note>;
export type Files = z.infer<typeof filesSchema>;

export function problemText(text: string): string {
  return text.slice(0, MAX_PROBLEM_CHARS);
}

export function redactFiles(redactor: Redactor, files: Files): Files {
  const clean = (text: string): string => redactor.redact(text);
  return {
    ...files,
    result: files.result === undefined ? undefined : clean(files.result),
    notes: files.notes?.map((entry) => ({ ...entry, text: clean(entry.text) })),
    problems: files.problems?.map((text) => clean(text)),
  };
}

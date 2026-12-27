import { z } from 'zod';
import { MAX_AREA_BYTES, MAX_FILE_BYTES, MAX_FILES, MEMORY_NAME_PATTERN } from '../../memory/areas.js';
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

export function urlCredentials(address: string): string[] {
  const userinfo = /^[a-z]+:\/\/([^/?#]*)@/i.exec(address)?.[1];
  return userinfo === undefined ? [] : [address, userinfo, ...userinfo.split(':')];
}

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
  repo: z.string().max(MAX_REPO_CHARS).regex(REPO_PATTERN).refine((value) => urlCredentials(value).length === 0, 'repo address holds a credential'),
  baseRef: z.string().regex(REF_PATTERN),
  bundle: bundle.optional(),
  notes: notes.optional(),
});

export const filesSchema = z.object({
  result: z.string().refine((value) => Buffer.byteLength(value) <= MAX_RESULT_BYTES, 'result is too large').optional(),
  notes: notes.optional(),
  bundle: bundle.optional(),
  problems: z.array(z.string().max(MAX_PROBLEM_CHARS)).optional(),
  unsavedCommits: z.string().max(MAX_PROBLEM_CHARS).optional(),
});

export type Workspace = z.infer<typeof workspaceSchema>;
export type Note = z.infer<typeof note>;
export type Files = z.infer<typeof filesSchema>;

function fitNotes(entries: readonly Note[], problems: string[]): Note[] {
  const used = { project: 0, shared: 0 };
  return entries.filter((entry) => {
    const bytes = Buffer.byteLength(entry.text);
    if (bytes > MAX_FILE_BYTES || used[entry.area] + bytes > MAX_AREA_BYTES) {
      problems.push(`the ${entry.area} note ${entry.name} is too large, so it was not saved`);
      return false;
    }
    used[entry.area] += bytes;
    return true;
  });
}

function fitFiles(files: Files): Files {
  const problems = [...(files.problems ?? [])];
  const notes = files.notes === undefined ? undefined : fitNotes(files.notes, problems);
  const fits = files.result === undefined || Buffer.byteLength(files.result) <= MAX_RESULT_BYTES;
  if (!fits) problems.push('the result file is too large, so it was not saved');
  return {
    ...files,
    result: fits ? files.result : undefined,
    notes,
    problems: problems.length === 0 ? undefined : problems.map((text) => text.slice(0, MAX_PROBLEM_CHARS)),
  };
}

export function redactFiles(redact: (text: string) => string, files: Files): Files {
  return fitFiles({
    ...files,
    result: files.result === undefined ? undefined : redact(files.result),
    notes: files.notes?.map((entry) => ({ ...entry, text: redact(entry.text) })),
    problems: files.problems?.map((text) => redact(text)),
    unsavedCommits: files.unsavedCommits === undefined ? undefined : redact(files.unsavedCommits).slice(0, MAX_PROBLEM_CHARS),
  });
}

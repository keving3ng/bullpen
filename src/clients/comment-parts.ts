import { randomBytes } from 'node:crypto';
import type { WorkbenchComment } from './workbench.js';

export const COMMENT_FIELD_CHARS = 600;
const MARKER_ROOM_CHARS = 22;
const PART_ID_BYTES = 3;
const PART_CHARS = COMMENT_FIELD_CHARS - MARKER_ROOM_CHARS;
const PART_MARKER = /^\(part (\d+)\/(\d+)(?: ([0-9a-f]{6}))?\) /;
const WHITESPACE = /\s/;

export interface CommentShape {
  type: 'note';
  to: string;
}

export const NEXT_AGENT_NOTE: CommentShape = { type: 'note', to: 'the next agent' };

export function commentPayload(text: string, shape: CommentShape | undefined): Record<string, string> {
  if (shape === undefined) return { type: 'activity', kind: 'automatic', text };
  return { type: shape.type, to: shape.to, do: text };
}

function isBreak(chars: readonly string[], at: number): boolean {
  return WHITESPACE.test(chars[at] ?? '') && !WHITESPACE.test(chars[at - 1] ?? '');
}

function cutLength(chars: readonly string[], from: number, size: number): number {
  if (chars.length - from <= size) return chars.length - from;
  for (let length = size; length > size / 2; length -= 1) {
    if (isBreak(chars, from + length)) return length;
  }
  return size;
}

export function splitAtSpaces(text: string, size: number): string[] {
  const chars = Array.from(text);
  const chunks: string[] = [];
  let from = 0;
  while (from < chars.length) {
    const length = cutLength(chars, from, size);
    chunks.push(chars.slice(from, from + length).join(''));
    from += length;
  }
  return chunks;
}

export function commentParts(text: string): string[] {
  const chars = Array.from(text.replaceAll('\0', '').trim());
  if (chars.length <= COMMENT_FIELD_CHARS) return [chars.join('')];
  const chunks = splitAtSpaces(chars.join(''), PART_CHARS);
  const id = randomBytes(PART_ID_BYTES).toString('hex');
  return chunks.map((chunk, index) => `(part ${index + 1}/${chunks.length} ${id}) ${chunk}`);
}

interface RenderedShape {
  labels: readonly string[];
  unspoken: readonly string[];
}

const RENDERED_SHAPES: ReadonlyMap<string, RenderedShape> = new Map(Object.entries({
  Decision: { labels: ['What', 'By', 'Proof'], unspoken: ['By'] },
  Finding: { labels: ['Learned', 'Evidence', 'Changes'], unspoken: [] },
  Handoff: { labels: ['Done', 'Left', 'Saved at'], unspoken: [] },
  Review: { labels: ['Verdict', 'Fix'], unspoken: ['Verdict'] },
  Note: { labels: ['To', 'Do'], unspoken: ['To'] },
}));
const REPORTED_DECISION = /^Reported by \S+$/;

export interface SpokenWords {
  body: string;
  aside?: string;
}

function spokenLines(shape: RenderedShape, lines: readonly string[]): SpokenWords {
  const pending = [...shape.labels];
  const spoken: string[] = [];
  const aside: string[] = [];
  for (const line of lines) {
    const label = pending.find((each) => line.startsWith(`${each}: `));
    if (label === undefined) {
      spoken.push(line);
      continue;
    }
    pending.splice(0, pending.indexOf(label) + 1);
    (shape.unspoken.includes(label) ? aside : spoken).push(line.slice(label.length + 2));
  }
  return { body: spoken.join('\n'), ...(aside.length > 0 ? { aside: aside.join('\n') } : {}) };
}

export function spokenWords(body: string): SpokenWords {
  const [heading = '', ...lines] = body.split('\n');
  const shape = RENDERED_SHAPES.get(REPORTED_DECISION.test(heading) ? 'Decision' : heading);
  const openers = heading === 'Note' ? shape?.labels : shape?.labels.slice(0, 1);
  if (shape === undefined || !openers?.some((label) => lines[0]?.startsWith(`${label}: `))) return { body };
  return spokenLines(shape, lines);
}

interface OpenComment {
  comment: WorkbenchComment;
  part: number;
  parts: number;
}

function appended(open: Map<string, OpenComment>, author: string, part: number, parts: number, said: WorkbenchComment): boolean {
  const earlier = open.get(author);
  if (earlier === undefined || earlier.parts !== parts || earlier.part + 1 !== part) return false;
  earlier.comment.body += said.body;
  earlier.comment.createdAt = said.createdAt;
  if (said.aside !== undefined) earlier.comment.aside = [earlier.comment.aside, said.aside].filter(Boolean).join('\n');
  earlier.part = part;
  if (part === parts) open.delete(author);
  return true;
}

function markAbandoned(unfinished: OpenComment | undefined): void {
  if (unfinished === undefined) return;
  const { comment, part, parts } = unfinished;
  comment.body = `${comment.body}\n(incomplete: ${part} of ${parts} parts)`;
  comment.incomplete = true;
}

export function rejoinParts(comments: readonly WorkbenchComment[]): WorkbenchComment[] {
  const joined: WorkbenchComment[] = [];
  const open = new Map<string, OpenComment>();
  const seen = new Set<string>();
  for (const comment of comments) {
    const marker = PART_MARKER.exec(comment.body);
    const [part, parts] = [Number(marker?.[1]), Number(marker?.[2])];
    const body = comment.body.slice(marker?.[0].length ?? 0);
    const id = marker?.[3];
    const author = `${comment.actorAuthenticated === true}:${comment.actor}:${id ?? ''}`;
    if (id !== undefined && seen.has(`${author}:${part}`)) continue;
    if (id !== undefined) seen.add(`${author}:${part}`);
    if (part > 1 && appended(open, author, part, parts, { ...comment, body })) continue;
    if (part !== 1 || parts < 2) {
      joined.push(part > 1 ? { ...comment, incomplete: true } : comment);
      continue;
    }
    markAbandoned(open.get(author));
    const first = { ...comment, body };
    joined.push(first);
    open.set(author, { comment: first, part, parts });
  }
  for (const unfinished of open.values()) markAbandoned(unfinished);
  return joined;
}

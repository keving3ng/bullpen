/**
 * Kevin reads Bullpen on a phone, in Telegram, as plain text (no parse_mode). Every message passes
 * through here on its way out, so the layout holds whatever the prompt produced:
 * - markdown markers that would show literally (**bold**, # headings) are removed, outside code;
 * - a line longer than PHONE_LINE_LIMIT is broken at sentence ends, one sentence per line;
 * - runs of blank lines collapse to one;
 * - a long message is sent as several bubbles, split at blank lines (between sections).
 * Fenced code blocks (```) are left exactly as written.
 */

export const PHONE_LINE_LIMIT = 160;
export const PHONE_BUBBLE_LIMIT = 1200;

const CODE_FENCE = '```';
const BOLD_PATTERN = /\*\*(.+?)\*\*/g;
const INLINE_CODE_PATTERN = /(`[^`]*`)/;
const HEADING_PATTERN = /^#{1,6}\s+/;
const BULLET_PATTERN = /^(\s*(?:[-•*]|\d+[.)])\s+)/;
const SENTENCE_END_PATTERN = /(?<=[.!?;])(?<!\b(?:e\.g|i\.e|etc|vs)\.)\s+(?=\S)/;
const CONTINUATION_BULLET = '- ';
const WRAP_INDENT = '  ';
const CLAUSE_END_PATTERN = /(?<=,)\s+(?=\S)/;

/** Removes heading and bold markers. Inline code spans (`...`) are kept exactly. */
function stripMarkdown(line: string): string {
  const parts = line.replace(HEADING_PATTERN, '').split(INLINE_CODE_PATTERN);
  return parts.map((part, index) => (index % 2 === 1 ? part : part.replace(BOLD_PATTERN, '$1'))).join('');
}

/** Wraps a line that is still too long at commas; later pieces are indented. A line with no comma stays whole. */
function wrapAtClauses(line: string): string[] {
  if (line.length <= PHONE_LINE_LIMIT) return [line];
  const lines: string[] = [];
  let current = '';
  for (const clause of line.split(CLAUSE_END_PATTERN)) {
    const joined = current === '' ? clause : `${current} ${clause}`;
    if (current !== '' && joined.length > PHONE_LINE_LIMIT) {
      lines.push(current);
      current = `${WRAP_INDENT}${clause}`;
      continue;
    }
    current = joined;
  }
  lines.push(current);
  return lines;
}

/** Splits a long line into one line per sentence, then wraps any sentence still too long. A bullet's later sentences become bullets too. */
function breakLongLine(line: string): string[] {
  if (line.length <= PHONE_LINE_LIMIT) return [line];
  const bullet = BULLET_PATTERN.exec(line)?.[1];
  const body = bullet === undefined ? line : line.slice(bullet.length);
  const sentences = body.split(SENTENCE_END_PATTERN).filter((sentence) => sentence.length > 0);
  const first = `${bullet ?? ''}${sentences[0] ?? ''}`;
  const rest = sentences.slice(1).map((sentence) => (bullet === undefined ? sentence : `${CONTINUATION_BULLET}${sentence}`));
  return [first, ...rest].flatMap(wrapAtClauses);
}

function isFence(line: string): boolean {
  return line.trimStart().startsWith(CODE_FENCE);
}

/** Lays text out for a phone screen (see the file comment). Idempotent. */
export function layoutForPhone(text: string): string {
  const out: string[] = [];
  let inCode = false;
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    if (isFence(raw)) {
      inCode = !inCode;
      out.push(raw.trimEnd());
      continue;
    }
    if (inCode) {
      out.push(raw);
      continue;
    }
    out.push(...breakLongLine(stripMarkdown(raw.trimEnd())));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Groups sections (split at blank lines) into bubbles of at most PHONE_BUBBLE_LIMIT characters. A longer section stays whole. */
export function phoneBubbles(text: string): string[] {
  const sections = text.split('\n\n').filter((section) => section.trim().length > 0);
  const bubbles: string[] = [];
  let current = '';
  for (const section of sections) {
    const joined = current === '' ? section : `${current}\n\n${section}`;
    if (current !== '' && joined.length > PHONE_BUBBLE_LIMIT) {
      bubbles.push(current);
      current = section;
      continue;
    }
    current = joined;
  }
  if (current !== '') bubbles.push(current);
  return bubbles;
}

function withoutInlineCode(line: string): string {
  return line.split(INLINE_CODE_PATTERN).filter((_part, index) => index % 2 === 0).join('');
}

/** What makes text hard to read on a phone. Empty when it is fine. */
export function phoneFormatProblems(text: string): string[] {
  const problems: string[] = [];
  let inCode = false;
  for (const line of text.split('\n')) {
    if (isFence(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (line.length > PHONE_LINE_LIMIT) problems.push(`line over ${PHONE_LINE_LIMIT} chars: ${line.slice(0, 40)}…`);
    if (HEADING_PATTERN.test(line)) problems.push(`markdown heading: ${line.slice(0, 40)}`);
    if (/\*\*.+?\*\*/.test(withoutInlineCode(line))) problems.push(`markdown bold: ${line.slice(0, 40)}`);
  }
  if (/\n{3,}/.test(text)) problems.push('more than one blank line in a row');
  return problems;
}

export const PHONE_LINE_LIMIT = 160;
export const PHONE_BUBBLE_LIMIT = 1200;

const FENCE_LINE = /(?:^|\n)[^\S\n]*```[^\n]*?(?=\r?\n|$)/g;
const EXCESS_BLANK_LINES = /\n{3,}/g;
const BOLD_PATTERN = /\*\*(.+?)\*\*/g;
const INLINE_CODE_PATTERN = /(`[^`]*`)/;
const HEADING_PATTERN = /^#{1,6}\s+/;
const BULLET_PATTERN = /^(\s*(?:[-•*]|\d+[.)])\s+)/;
const SENTENCE_END_PATTERN = /(?<=[.!?;])(?<!\b(?:e\.g|i\.e|etc|vs)\.)\s+(?=\S)/;
const CONTINUATION_BULLET = '- ';
const WRAP_INDENT = '  ';
const CLAUSE_END_PATTERN = /(?<=,)\s+(?=\S)/;

function stripMarkdown(line: string): string {
  const parts = line.replace(HEADING_PATTERN, '').split(INLINE_CODE_PATTERN);
  return parts.map((part, index) => (index % 2 === 1 ? part : part.replace(BOLD_PATTERN, '$1'))).join('');
}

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

function breakLongLine(line: string): string[] {
  if (line.length <= PHONE_LINE_LIMIT) return [line];
  const bullet = BULLET_PATTERN.exec(line)?.[1];
  const body = bullet === undefined ? line : line.slice(bullet.length);
  const sentences = body.split(SENTENCE_END_PATTERN).filter((sentence) => sentence.length > 0);
  const first = `${bullet ?? ''}${sentences[0] ?? ''}`;
  const rest = sentences.slice(1).map((sentence) => (bullet === undefined ? sentence : `${CONTINUATION_BULLET}${sentence}`));
  return [first, ...rest].flatMap(wrapAtClauses);
}

function splitFencedCode(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (const match of text.matchAll(FENCE_LINE)) {
    const fence = match[0];
    const boundary = parts.length % 2 === 0
      ? match.index + (fence.startsWith('\n') ? 1 : 0)
      : match.index + fence.length;
    parts.push(text.slice(start, boundary));
    start = boundary;
  }
  parts.push(text.slice(start));
  return parts;
}

export function collapseBlankLines(text: string): string {
  return splitFencedCode(text).map((part, index) => (index % 2 === 0 ? part.replace(EXCESS_BLANK_LINES, '\n\n') : part)).join('');
}

export function layoutForPhone(text: string): string {
  const parts = splitFencedCode(text);
  return parts.map((part, index) => {
    if (index % 2 === 1) return part;
    const prose = part.replace(/\r\n/g, '\n').split('\n')
      .flatMap((line) => breakLongLine(stripMarkdown(line.trimEnd())))
      .join('\n').replace(EXCESS_BLANK_LINES, '\n\n');
    const trimmedStart = index === 0 ? prose.trimStart() : prose;
    return index === parts.length - 1 ? trimmedStart.trimEnd() : trimmedStart;
  }).join('');
}

function splitParagraphs(text: string): string[] {
  const sections = [''];
  for (const [index, part] of splitFencedCode(text).entries()) {
    const [first = '', ...rest] = index % 2 === 0 ? part.split('\n\n') : [part];
    sections[sections.length - 1] += first;
    for (const section of rest) sections.push(section);
  }
  return sections.filter((section) => section.trim().length > 0);
}

export function phoneBubbles(text: string): string[] {
  const sections = splitParagraphs(text);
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

export function phoneFormatProblems(text: string): string[] {
  const problems: string[] = [];
  const prose = splitFencedCode(text).filter((_part, index) => index % 2 === 0);
  for (const line of prose.flatMap((part) => part.split('\n'))) {
    if (line.length > PHONE_LINE_LIMIT) problems.push(`line over ${PHONE_LINE_LIMIT} chars: ${line.slice(0, 40)}…`);
    if (HEADING_PATTERN.test(line)) problems.push(`markdown heading: ${line.slice(0, 40)}`);
    if (/\*\*.+?\*\*/.test(withoutInlineCode(line))) problems.push(`markdown bold: ${line.slice(0, 40)}`);
  }
  if (prose.some((part) => part.search(EXCESS_BLANK_LINES) >= 0)) problems.push('more than one blank line in a row');
  return problems;
}

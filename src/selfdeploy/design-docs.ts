import type { DiffPart } from './reviewer.js';

export interface DocSection {
  path: string;
  heading: string;
  text: string;
}

type GitRunner = (args: string[]) => Promise<string>;

export const MAX_DESIGN_CHARS = 60_000;
const MAX_SECTION_CHARS = 3_000;
const MIN_WORD_CHARS = 4;
const PATH_WEIGHT = 4;
const TICKET_WEIGHT = 3;
const NAME_WEIGHT = 2;
const MAX_TERM_LINE_CHARS = 2000;
const DOC_FILE = /^(?:docs\/.+\.md|(?:.+\/)?AGENTS\.md)$/;
const HEADING = /^(#{1,6})\s+(.+?)\s*$/;
const CODE_FENCE = /^\s*(?:```|~~~)/;
const BLOCK_START = /^(?:\s*$|(?:-|\*|\d+\.)\s|\*\*)/;
const TICKET_ID = /\b[A-Z][A-Z0-9]*-\d+\b/g;
const FILE_PATH = /[\w@.-]+(?:\/[\w@.-]+)+/g;
const NAME = /[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)*/g;
const WORD = /[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g;
const CHANGED_LINE = /^[+-](?!\+\+ |-- )(.*)$/gm;
const TRAILING_DOTS = /\.+$/;

function pieces(lines: readonly string[]): string[] {
  const out: string[] = [];
  let current = '';
  const flush = (): void => {
    if (current.trim() !== '') out.push(current.trimEnd());
    current = '';
  };
  for (const line of lines) {
    const full = current.length + line.length > MAX_SECTION_CHARS;
    if (full || (current.length > MAX_SECTION_CHARS / 2 && BLOCK_START.test(line))) flush();
    current += `${line}\n`;
  }
  flush();
  return out;
}

export function docSections(path: string, markdown: string): DocSection[] {
  const sections: DocSection[] = [];
  let trail: string[] = [];
  let lines: string[] = [];
  let inCode = false;
  const flush = (): void => {
    const heading = trail.join(' > ');
    sections.push(...pieces(lines).map((text) => ({ path, heading, text })));
    lines = [];
  };
  for (const line of markdown.split('\n')) {
    if (CODE_FENCE.test(line)) inCode = !inCode;
    const heading = inCode ? null : HEADING.exec(line.slice(0, MAX_TERM_LINE_CHARS));
    if (heading === null) {
      lines.push(line);
      continue;
    }
    flush();
    const depth = (heading[1] ?? '').length;
    trail = [...trail.slice(0, depth - 1), heading[2] ?? ''];
  }
  flush();
  return sections;
}

export async function readDesignDocs(git: GitRunner, commit: string): Promise<DocSection[]> {
  const listed = await git(['ls-tree', '-r', '--name-only', commit]);
  const sections: DocSection[] = [];
  for (const path of listed.split('\n').filter((name) => DOC_FILE.test(name))) {
    sections.push(...docSections(path, await git(['show', `${commit}:${path}`])));
  }
  return sections;
}

function addTerms(source: string, weights: Map<string, number>): void {
  const text = source.split('\n').map((line) => line.slice(0, MAX_TERM_LINE_CHARS)).join('\n');
  const add = (term: string, weight: number): void => {
    if ((weights.get(term) ?? 0) < weight) weights.set(term, weight);
  };
  for (const [id] of text.matchAll(TICKET_ID)) add(id.toLowerCase(), TICKET_WEIGHT);
  for (const [path] of text.matchAll(FILE_PATH)) add(path.replace(TRAILING_DOTS, '').toLowerCase(), PATH_WEIGHT);
  for (const [name] of text.matchAll(NAME)) {
    const words = (name.match(WORD) ?? []).filter((word) => word.length >= MIN_WORD_CHARS);
    if (words.length > 1) add(name.toLowerCase(), NAME_WEIGHT);
    for (const word of words) add(word.toLowerCase(), 1);
  }
}

function termsOf(text: string): Map<string, number> {
  const weights = new Map<string, number>();
  addTerms(text, weights);
  return weights;
}

function shown(section: DocSection): string {
  return `[${section.path}] ${section.heading}\n${section.text}\n`;
}

export function relevantDesign(sections: readonly DocSection[], part: DiffPart, about: string): string {
  const changed = [...part.text.matchAll(CHANGED_LINE)].map(([, line]) => line ?? '').join('\n');
  const wanted = termsOf(`${part.files.join('\n')}\n${about}\n${changed}`);
  const indexed = sections.map((section, at) => ({ at, body: shown(section), terms: termsOf(`${section.heading}\n${section.text}`) }));
  const holders = new Map<string, number>();
  for (const { terms } of indexed) for (const term of terms.keys()) holders.set(term, (holders.get(term) ?? 0) + 1);
  const score = (terms: ReadonlyMap<string, number>): number => {
    let total = 0;
    for (const term of terms.keys()) total += (wanted.get(term) ?? 0) * Math.log(sections.length / (holders.get(term) ?? 1) + 1);
    return total / Math.sqrt(terms.size);
  };
  const ranked = indexed.map((entry) => ({ ...entry, score: score(entry.terms) })).filter((entry) => entry.score > 0).sort((a, b) => b.score - a.score);
  let used = 0;
  const kept = ranked.filter(({ body }) => {
    used += body.length + 1;
    return used <= MAX_DESIGN_CHARS;
  });
  return kept.sort((a, b) => a.at - b.at).map(({ body }) => body).join('\n');
}

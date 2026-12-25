import type { WorkbenchTicket } from '../clients/workbench.js';

export type AssumptionKind = 'existing_fix' | 'duplicate' | 'stale_decision' | 'open_prerequisite' | 'missing_reference' | 'unverifiable_acceptance';

export interface AssumptionFinding {
  kind: AssumptionKind;
  certainty: 'concrete' | 'uncertain';
  evidence: string;
  next: string;
  waitsOn?: string;
}

export interface MainCommit {
  sha: string;
  subject: string;
}

export interface CitedTicket {
  id: string;
  status: string;
  title: string;
  merged: boolean;
  dependsOn: readonly string[];
  parentId?: string;
}

export type OpenTicket = Pick<WorkbenchTicket, 'id' | 'title' | 'dependsOn' | 'parentId'>;
export type CheckedTicket = Pick<WorkbenchTicket, 'id' | 'title' | 'description' | 'acceptance' | 'dependsOn' | 'parentId'>;

export interface AssumptionFacts {
  ticketPrefixes: readonly string[];
  cited: readonly CitedTicket[];
  openTickets: readonly OpenTicket[];
  ownCommits: readonly MainCommit[];
  recentCommits: readonly MainCommit[];
  repoFiles: readonly string[];
}

export const MISSING_STATUS = 'missing';
const DONE_STATUS = 'done';
const CANCELLED_STATUS = 'cancelled';
const MAX_PER_KIND = 3;
const MIN_SHARED_WORDS = 4;
const SIMILAR_TITLE = 0.6;
const MAX_TITLE_CHARS = 120;

const FILE_PATH = /(?<![\w./-])(?:\.\/)?((?:[\w.-]+\/)+[\w.-]*\w\.[A-Za-z]\w{0,5})(?![\w/*])/g;
const MAKES_OR_MOVES = /\b(?:add|create|new|write|introduce|generate|rename|move|delete|remove|save|output)\b/i;
const WORKBENCH_DOCUMENT = /\bDOC-[0-9A-F]{8,}\b/g;
const PREREQUISITE_PHRASE = '(?:depends?\\s+on|blocked\\s+(?:by|on)|waits?\\s+(?:for|on)|waiting\\s+(?:for|on)|prerequisites?:?)';
const VAGUE_ACCEPTANCE = /^(?:(?:it|this|everything|all of it)\s+)?(?:(?:should|must)\s+)?(?:(?:done|finished)\s+when\s+(?:it|this)\s+)?(?:just\s+)?(?:works?(?:\s+(?:well|fine|properly|correctly|as expected))?|looks?\s+(?:good|nice|better|right)|(?:is|be)\s+(?:good|better|clean|fast|done)|as expected|n\/a|tbd|todo|\?+)$/i;
const FILLER_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'when', 'not', 'its', 'has', 'are', 'was', 'only', 'also']);

function textOf(ticket: CheckedTicket): string {
  return [ticket.title, ticket.description, ticket.acceptance].join('\n');
}

function sentencesOf(text: string): string[] {
  return text.split(/\n|(?<=[.!?;])\s+/).map((sentence) => sentence.replace(/^[\s>*#-]+/, '').replace(/[\s.;!*]+$/, '')).filter((sentence) => sentence !== '');
}

function idPattern(prefixes: readonly string[]): string {
  return `(?:${prefixes.map((prefix) => prefix.toUpperCase().replace(/[^A-Z0-9]/g, '\\$&')).join('|')})-\\d+\\b`;
}

export function citedTicketIds(ticket: CheckedTicket, prefixes: readonly string[]): string[] {
  if (prefixes.length === 0) return [];
  const own = ticket.id.toUpperCase();
  const prerequisites = [...prerequisitesOf(ticket, prefixes)].map(([id]) => id);
  const cited = [...textOf(ticket).matchAll(new RegExp(`\\b${idPattern(prefixes)}`, 'g'))].map((match) => match[0]);
  return [...new Set([...prerequisites, ...cited])].filter((id) => id !== own);
}

interface StatedPrerequisite {
  sentence: string;
  plain: boolean;
}

function strongerOf(earlier: StatedPrerequisite | undefined, later: StatedPrerequisite): StatedPrerequisite {
  return earlier?.plain === true ? earlier : later;
}

function prerequisitesOf(ticket: CheckedTicket, prefixes: readonly string[]): Map<string, StatedPrerequisite> {
  const id = idPattern(prefixes);
  const list = `${id}(?:\\s*(?:,\\s*and|,|and|&)\\s*${id})*`;
  const mentioned = new RegExp(`\\b${PREREQUISITE_PHRASE}\\s+(?:tickets?\\s+)?(${list})`, 'i');
  const plain = new RegExp(`^(?:(?:this(?:\\s+(?:ticket|work))?|it)\\s+)?(?:is\\s+)?${PREREQUISITE_PHRASE}\\s+(?:tickets?\\s+)?${list}(?:\\s+first)?$`, 'i');
  const found = new Map<string, StatedPrerequisite>();
  for (const sentence of sentencesOf([ticket.description, ticket.acceptance].join('\n'))) {
    const ids = mentioned.exec(sentence)?.[1]?.toUpperCase().match(new RegExp(id, 'g')) ?? [];
    const stated = { sentence, plain: plain.test(sentence) };
    for (const each of ids) found.set(each, strongerOf(found.get(each), stated));
  }
  return found;
}

export function plainPrerequisites(ticket: CheckedTicket, prefixes: readonly string[]): string[] {
  return prefixes.length === 0 ? [] : [...prerequisitesOf(ticket, prefixes)].filter(([, stated]) => stated.plain).map(([id]) => id);
}

function wordsOf(title: string): Set<string> {
  const words = title.toLowerCase().replace(/\b[a-z][a-z0-9]*-\d+\b/g, ' ').match(/[a-z][a-z0-9]{2,}/g) ?? [];
  return new Set(words.filter((word) => !FILLER_WORDS.has(word)).map((word) => word.replace(/s$/, '')));
}

function similarTitles(left: string, right: string): boolean {
  const [a, b] = [wordsOf(left), wordsOf(right)];
  const shared = [...a].filter((word) => b.has(word)).length;
  return shared >= MIN_SHARED_WORDS && shared / (a.size + b.size - shared) >= SIMILAR_TITLE;
}

function quoted(text: string): string {
  return `"${text.slice(0, MAX_TITLE_CHARS)}"`;
}

function existingFixes(ticket: CheckedTicket, facts: AssumptionFacts): AssumptionFinding[] {
  const own = facts.ownCommits.map((commit) => ({
    kind: 'existing_fix' as const, certainty: 'uncertain' as const,
    evidence: `commit ${commit.sha} on main already names ${ticket.id}: ${quoted(commit.subject)}`,
    next: 'check the acceptance against main first; if it already holds, do not build it again: report that commit',
  }));
  const seen = new Set(facts.ownCommits.map((commit) => commit.sha));
  const alike = facts.recentCommits.filter((commit) => !seen.has(commit.sha) && similarTitles(commit.subject, ticket.title)).map((commit) => ({
    kind: 'existing_fix' as const, certainty: 'uncertain' as const,
    evidence: `commit ${commit.sha} on main reads like this ticket: ${quoted(commit.subject)}`,
    next: 'read that commit before building; the match is by title words only',
  }));
  return [...own, ...alike].slice(0, MAX_PER_KIND);
}

function isRelated(ticket: CheckedTicket, other: OpenTicket): boolean {
  const own = ticket.id.toUpperCase();
  const id = other.id.toUpperCase();
  return id === own || ticket.parentId === id || other.parentId === own
    || (ticket.dependsOn ?? []).includes(id) || (other.dependsOn ?? []).includes(own);
}

function duplicates(ticket: CheckedTicket, facts: AssumptionFacts): AssumptionFinding[] {
  return facts.openTickets.filter((other) => !isRelated(ticket, other) && similarTitles(other.title, ticket.title)).slice(0, MAX_PER_KIND).map((other) => ({
    kind: 'duplicate', certainty: 'uncertain',
    evidence: `open ticket ${other.id} has a similar title: ${quoted(other.title)}`,
    next: 'do this ticket as written and name the possible duplicate in the summary; never close either ticket for it',
  }));
}

function waitsBackOn(ticket: CheckedTicket, prerequisite: CitedTicket, facts: AssumptionFacts): boolean {
  const own = ticket.id.toUpperCase();
  if (ticket.parentId === prerequisite.id || prerequisite.parentId === own) return true;
  const waits = new Map([...facts.openTickets, ...facts.cited].map((each) => [each.id.toUpperCase(), each.dependsOn ?? []]));
  const seen = new Set<string>();
  const queue = [prerequisite.id];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (id === own) return true;
    if (!seen.has(id)) queue.push(...(waits.get(id) ?? []));
    seen.add(id);
  }
  return false;
}

function prerequisiteFinding(ticket: CheckedTicket, cited: CitedTicket, stated: StatedPrerequisite, facts: AssumptionFacts): AssumptionFinding | undefined {
  if (cited.status === DONE_STATUS) return undefined;
  const says = `the ticket says ${quoted(stated.sentence)}`;
  if (cited.status === MISSING_STATUS || cited.status === CANCELLED_STATUS) {
    const missing = cited.status === MISSING_STATUS;
    return {
      kind: missing ? 'missing_reference' : 'stale_decision', certainty: stated.plain ? 'concrete' : 'uncertain',
      evidence: `${says}, and ${missing ? `Workbench has no ticket ${cited.id}` : `${cited.id} was cancelled`}`,
      next: 'correct or drop that prerequisite, then move the ticket back to Ready',
    };
  }
  if (cited.merged) {
    return { kind: 'open_prerequisite', certainty: 'uncertain', evidence: `${says}, and ${cited.id} is merged to main but not live yet`, next: 'build on main; stop only if this work needs it live' };
  }
  const wait = stated.plain && !waitsBackOn(ticket, cited, facts);
  return {
    kind: 'open_prerequisite', certainty: wait ? 'concrete' : 'uncertain',
    evidence: `${says}, and ${cited.id} is still ${cited.status}`,
    next: wait ? `wait for ${cited.id}` : `check whether this work really needs ${cited.id} first`,
    ...(wait ? { waitsOn: cited.id } : {}),
  };
}

function citationFinding(cited: CitedTicket): AssumptionFinding | undefined {
  if (cited.status === MISSING_STATUS) {
    return { kind: 'missing_reference', certainty: 'uncertain', evidence: `the ticket cites ${cited.id}, and Workbench has no such ticket`, next: 'do not guess what it said; report blocked if the work needs it' };
  }
  if (cited.status !== CANCELLED_STATUS) return undefined;
  return { kind: 'stale_decision', certainty: 'uncertain', evidence: `the ticket cites ${cited.id} (${quoted(cited.title)}), which was cancelled`, next: 'check that what it takes from that ticket still stands' };
}

function citations(ticket: CheckedTicket, facts: AssumptionFacts): AssumptionFinding[] {
  const linked = new Set(ticket.dependsOn ?? []);
  const stated = facts.ticketPrefixes.length === 0 ? new Map<string, never>() : prerequisitesOf(ticket, facts.ticketPrefixes);
  return facts.cited.flatMap((cited) => {
    const prerequisite = linked.has(cited.id) ? undefined : stated.get(cited.id);
    const finding = prerequisite === undefined ? citationFinding(cited) : prerequisiteFinding(ticket, cited, prerequisite, facts);
    return finding === undefined ? [] : [finding];
  });
}

function missingFiles(ticket: CheckedTicket, facts: AssumptionFacts): AssumptionFinding[] {
  const files = new Set(facts.repoFiles);
  const folders = new Set(facts.repoFiles.filter((file) => file.includes('/')).map((file) => file.split('/')[0]));
  const named = sentencesOf(textOf(ticket)).filter((sentence) => !MAKES_OR_MOVES.test(sentence)).flatMap((sentence) => [...sentence.matchAll(FILE_PATH)].map((match) => match[1] ?? ''));
  return [...new Set(named)].filter((path) => folders.has(path.split('/')[0]) && !files.has(path)).slice(0, MAX_PER_KIND).map((path) => {
    const name = path.split('/').at(-1);
    const moved = facts.repoFiles.find((file) => file.split('/').at(-1) === name);
    return {
      kind: 'missing_reference', certainty: 'uncertain',
      evidence: `the ticket names ${path}, which is not on main${moved === undefined ? '' : ` (${moved} is)`}`,
      next: 'find where that code went before relying on what the ticket says about it',
    };
  });
}

function unreadableDocuments(ticket: CheckedTicket): AssumptionFinding[] {
  return [...new Set(textOf(ticket).match(WORKBENCH_DOCUMENT) ?? [])].slice(0, MAX_PER_KIND).map((id) => ({
    kind: 'missing_reference', certainty: 'uncertain',
    evidence: `the ticket cites Workbench document ${id}, which a run cannot open`,
    next: 'look for its text in the repository; do not guess it, and report blocked if the work needs it',
  }));
}

function acceptanceFindings(ticket: CheckedTicket): AssumptionFinding[] {
  const sentences = sentencesOf(ticket.acceptance);
  if (!sentences.every((sentence) => VAGUE_ACCEPTANCE.test(sentence))) return [];
  return [{
    kind: 'unverifiable_acceptance', certainty: 'uncertain',
    evidence: sentences.length === 0 ? 'the ticket has no acceptance criteria' : `the acceptance says only ${quoted(sentences.join('. '))}`,
    next: 'settle on checks that can pass or fail before building, and list them in the summary',
  }];
}

export function checkAssumptions(ticket: CheckedTicket, facts: AssumptionFacts): AssumptionFinding[] {
  return [
    ...citations(ticket, facts),
    ...existingFixes(ticket, facts),
    ...duplicates(ticket, facts),
    ...missingFiles(ticket, facts),
    ...unreadableDocuments(ticket),
    ...acceptanceFindings(ticket),
  ];
}

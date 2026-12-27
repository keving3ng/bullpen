import { releaseTickets } from './plan.js';

export interface UnknownNoticeCommit {
  sha: string;
  subject: string;
}

export interface UnknownNoticeInput {
  head: string;
  unknown: readonly string[];
  commits: readonly UnknownNoticeCommit[];
}

const TICKET_CODE = /\b[A-Z][A-Z0-9]*-\d+\b/gi;

function withoutTicketCodes(subject: string): string {
  return subject.replace(TICKET_CODE, '').replace(/\(\s*[,\s]*\)|\[\s*[,\s]*\]/g, '').replace(/^[\s:,&-]+/, '').trim();
}

export function unknownTicketNotice(input: UnknownNoticeInput): string {
  const unknown = new Set(input.unknown);
  const named = input.commits.filter((commit) => releaseTickets([commit.subject]).some((id) => unknown.has(id)));
  const lines = named.map((commit) => `• ${withoutTicketCodes(commit.subject) || 'a change with no description'}`);
  return [
    '⚠ Bullpen cannot release its newer changes',
    'These name a ticket that does not exist (a typo or a deleted one):',
    ...lines,
    'Either Leon files the missing ticket and they ship with the next push, or you ship them yourself: run `keg deploy bullpen` with the Keg CLI in jonas-config\'s scripts.',
  ].join('\n');
}

import { releaseTickets } from './plan.js';

export interface UnknownNoticeCommit {
  sha: string;
  subject: string;
}

export interface UnknownNoticeInput {
  head: string;
  /** Ticket ids the release's commits name that Workbench does not have. */
  unknown: readonly string[];
  /** The commits the release would carry, oldest first. */
  commits: readonly UnknownNoticeCommit[];
}

/**
 * BULLPEN-302: the refusal text for a release blocked by tickets Workbench does not have. It names each commit that
 * names one, so the fix can start from the commit, and says what unblocks the release.
 */
export function unknownTicketNotice(input: UnknownNoticeInput): string {
  const unknown = new Set(input.unknown);
  const ids = input.unknown.join(', ');
  const named = input.commits.filter((commit) => releaseTickets([commit.subject]).some((id) => unknown.has(id)));
  const commitLines = named.map((commit) => `  ${commit.sha.slice(0, 12)} ${commit.subject}`);
  return [
    `Bullpen cannot release main at ${input.head.slice(0, 12)}: these commits name ${ids}, which Workbench does not have:`,
    ...commitLines,
    'Keg will not take a self-deploy for a ticket it cannot find (a typo or a deleted ticket). To release, either:',
    `1. Create or fix ${ids} in Workbench, then push a new commit to main. The commits above are not retried.`,
    '2. Or ship main yourself as admin: run `keg deploy bullpen` with the Keg CLI in jonas-config\'s scripts.',
  ].join('\n');
}

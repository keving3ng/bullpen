export interface LandedCommit {
  sha: string;
  subject: string;
  state: 'in effect' | 'partly removed' | 'removed' | 'state unknown';
}

export const MAX_LANDED_COMMITS = 10;
const SHORT_SHA_CHARS = 12;
const MAX_SUBJECT_CHARS = 120;

export function namingPattern(ticketId: string): string {
  return `(^|[^A-Za-z0-9_-])${ticketId}($|[^A-Za-z0-9_-])`;
}

export function landedNote(ticketId: string, commits: readonly LandedCommit[]): string {
  if (commits.length === 0) return '';
  return [
    '',
    `## Commits already on main that name ${ticketId}`,
    'Work may have landed outside a run. Before changing anything, check these against the acceptance, and do only what is left. A commit naming the ticket does not show the ticket is finished.',
    ...commits.map((commit) => `- ${commit.sha.slice(0, SHORT_SHA_CHARS)} (${commit.state}): ${commit.subject.slice(0, MAX_SUBJECT_CHARS)}`),
    '',
  ].join('\n');
}

export function unreadableLandedNote(ticketId: string): string {
  return `\n## Commits already on main that name ${ticketId}\nBullpen could not read main. Run \`git log origin/main --grep=${ticketId}\` before changing anything, and do only what is left.\n`;
}

export interface RangeCommit {
  sha: string;
  subject: string;
}

export interface ScopeInput {
  ticketId: string;
  alsoTickets: readonly string[];
  commits: readonly RangeCommit[];
}

const TICKET_ID_PARTS = /^([A-Za-z][A-Za-z0-9_]*)-(\d+)$/;
const ALSO_SEPARATOR = /[,\s]+/;
const SHORT_SHA_LENGTH = 8;

export function parseAlsoTickets(value: string | undefined): string[] {
  return (value ?? '').split(ALSO_SEPARATOR).map((id) => id.trim().toUpperCase()).filter((id) => id !== '');
}

export function parseCommitList(value: string | undefined): Set<string> {
  return new Set((value ?? '').split(ALSO_SEPARATOR).filter((sha) => sha !== ''));
}

export function ticketsNamedBy(subject: string, prefix: string): string[] {
  const pattern = new RegExp(`(?<![A-Za-z0-9])${prefix}-(\\d+(?:/\\d+)*)(?![A-Za-z0-9])`, 'gi');
  const ids = new Set<string>();
  for (const match of subject.matchAll(pattern)) {
    for (const number of (match[1] ?? '').split('/')) ids.add(`${prefix.toUpperCase()}-${number}`);
  }
  return [...ids];
}

function prefixOf(ticketId: string): string | undefined {
  return TICKET_ID_PARTS.exec(ticketId)?.[1];
}

function commitsNamingOtherTickets(commits: ScopeInput['commits'], prefix: string, released: ReadonlySet<string>): Map<string, string[]> {
  const extra = new Map<string, string[]>();
  const named = commits.flatMap((commit) => ticketsNamedBy(commit.subject, prefix).map((id) => ({ id, commit })));
  for (const { id, commit } of named) {
    if (released.has(id)) continue;
    extra.set(id, [...(extra.get(id) ?? []), `${commit.sha.slice(0, SHORT_SHA_LENGTH)} ${commit.subject}`]);
  }
  return extra;
}

export function handOffNote(input: ScopeInput): string | undefined {
  const prefix = prefixOf(input.ticketId);
  if (prefix === undefined) return undefined;
  const released = new Set([input.ticketId.toUpperCase(), ...input.alsoTickets]);
  const extra = commitsNamingOtherTickets(input.commits, prefix, released);
  if (extra.size === 0) return undefined;
  const lines = [...extra].flatMap(([id, commits]) => commits.map((commit) => `  ${id}: ${commit}`));
  return [
    'Commits on main that name other tickets not live yet:',
    ...lines,
    `main also carries ${[...extra.keys()].join(', ')}, not live yet: Bullpen's release job ships main as a whole with every ticket on it and closes each once live (nothing to ask anyone)`,
  ].join('\n');
}

export function baseProblem(kegBase: string | undefined, base: string): string | undefined {
  if (kegBase === undefined || kegBase === base) return undefined;
  return `The diff base is ${base}, but Keg classifies against its own base ${kegBase}, which is not an ancestor of HEAD. Fetch origin and rebuild main from a clone that contains Keg's release commit, then run the self-deploy again.`;
}

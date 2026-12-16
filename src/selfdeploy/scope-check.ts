// BULLPEN-109: the deterministic scope check that runs before the self-deploy reviewer. BULLPEN-201: Bullpen releases
// main as a whole, so a range that carries tickets nobody named is no longer refused: a coordinator's self-deploy hands
// it to the release job (handOffNote), which names every ticket on main and lets the reviewer see the whole diff.

/** A commit in the range the release would carry: its sha and first message line. */
export interface RangeCommit {
  sha: string;
  subject: string;
}

export interface ScopeInput {
  ticketId: string;
  /** Other tickets the release carries on purpose (BULLPEN_SELF_DEPLOY_ALSO). */
  alsoTickets: readonly string[];
  commits: readonly RangeCommit[];
}

const TICKET_ID_PARTS = /^([A-Za-z][A-Za-z0-9_]*)-(\d+)$/;
const ALSO_SEPARATOR = /[,\s]+/;
const SHORT_SHA_LENGTH = 8;

/** The comma-separated BULLPEN_SELF_DEPLOY_ALSO value as ticket ids, upper-cased. */
export function parseAlsoTickets(value: string | undefined): string[] {
  return (value ?? '').split(ALSO_SEPARATOR).map((id) => id.trim().toUpperCase()).filter((id) => id !== '');
}

/**
 * Ticket ids of the released ticket's own project (same prefix) named in a commit subject, as `BULLPEN-54`,
 * `(BULLPEN-54)` or `BULLPEN-82/83`. Ids of other prefixes are ignored: words like SHA-256 or UTF-8 are not tickets.
 */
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

/** Per ticket id other than the released ones, the commits that name it. */
function commitsNamingOtherTickets(commits: ScopeInput['commits'], prefix: string, released: ReadonlySet<string>): Map<string, string[]> {
  const extra = new Map<string, string[]>();
  const named = commits.flatMap((commit) => ticketsNamedBy(commit.subject, prefix).map((id) => ({ id, commit })));
  for (const { id, commit } of named) {
    if (released.has(id)) continue;
    extra.set(id, [...(extra.get(id) ?? []), `${commit.sha.slice(0, SHORT_SHA_LENGTH)} ${commit.subject}`]);
  }
  return extra;
}

/**
 * BULLPEN-201: Bullpen releases main as a whole, not ticket by ticket. When the range also carries tickets nobody named
 * (BULLPEN_SELF_DEPLOY_ALSO), a coordinator's own self-deploy does not ship it: its credential names only its own
 * ticket, so Keg could not tell untrusted work in the range from trusted work. It hands the release to Bullpen's release
 * job, which names every ticket on main and ships them together. This is a note, never a question for Kevin.
 * Returns the note (commit lines first, the summary last) or undefined when the range carries only named tickets.
 */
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

/**
 * Why the diff base is not the one Keg classifies against, or undefined. Keg's base is the commit on its newest
 * release; when it records one and it is not the base in use (it is not an ancestor of HEAD), the reviewer would see a
 * different diff than Keg does.
 */
export function baseProblem(kegBase: string | undefined, base: string): string | undefined {
  if (kegBase === undefined || kegBase === base) return undefined;
  return `The diff base is ${base}, but Keg classifies against its own base ${kegBase}, which is not an ancestor of HEAD. Fetch origin and rebuild main from a clone that contains Keg's release commit, then run the self-deploy again.`;
}

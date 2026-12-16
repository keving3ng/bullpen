/**
 * BULLPEN-201: the short, explicit list of high-risk changes that need Kevin's approval. Everything else ships once the
 * tests and the reviewer pass it, with Keg's health watch and automatic rollback behind it. A release that hits a
 * category (or that the reviewer marks "needs Kevin") is submitted to Keg as `objected`, so Keg holds it for his tap
 * in keg-stamper. The list is documented in docs/OPERATIONS.md ("Kevin's approval: the high-risk list"); keep them equal.
 *
 * Keg's own rules (its protected list, and the large and dependency rules) can still hold a release Bullpen thinks is
 * low risk: Bullpen cannot change Keg. docs/keg-tap-free-releases.md is the Keg ticket that aligns them.
 */

export type RiskCategory = 'security core' | 'credential handling' | 'authority and untrusted content' | 'destructive data migration';

interface PathRule {
  category: RiskCategory;
  /** A path matches when it equals an entry, or starts with an entry that ends in `/`. */
  paths: readonly string[];
}

const PATH_RULES: readonly PathRule[] = [
  {
    category: 'security core',
    paths: [
      'Dockerfile',
      'keg.json',
      '.github/',
      'src/isolation.ts',
      'src/coordinator/env.ts',
      'src/coordinator/git.ts',
      'src/coordinator/guarded-push.ts',
      'src/coordinator/denied-paths.ts',
      'src/web/client-gate.ts',
      'src/web/host-check.ts',
      'src/selfdeploy/',
      'src/release/',
    ],
  },
  {
    category: 'credential handling',
    paths: [
      'src/secrets.ts',
      'src/secret-shape.ts',
      'src/store/redact.ts',
      'src/rotation/',
      'src/keg-token-presence.ts',
      'src/workbench-token.ts',
      'src/clients/keg.ts',
    ],
  },
  {
    category: 'authority and untrusted content',
    paths: [
      'src/untrusted.ts',
      'src/dispatch-authority.ts',
      'src/creator-auth.ts',
      'src/trusted-start.ts',
      'src/directives.ts',
      'src/owner-router.ts',
      'src/telegram.ts',
      'src/leon/persona.ts',
      'src/coordinator/prompt.ts',
      'config/projects.json',
    ],
  },
];

/** The schema file: an added line that drops or empties a table there is a destructive migration. */
const SCHEMA_FILE = 'src/store/db.ts';
const DESTRUCTIVE_SQL = /\b(DROP\s+(TABLE|COLUMN|INDEX|VIEW)|TRUNCATE|DELETE\s+FROM)\b/i;
const FILE_HEADER = /^\+\+\+ b\/(.+)$/;
const OLD_FILE_HEADER = /^--- a\/(.+)$/;
const DIFF_START = 'diff --git ';
const HUNK_START = '@@';
const GIT_HEADER = /^diff --git a\/(.+) b\/(.+)$/;

function matches(path: string, entry: string): boolean {
  return entry.endsWith('/') ? path.startsWith(entry) : path === entry;
}

interface DiffReading {
  paths: Set<string>;
  added: Map<string, string[]>;
  /** The file whose added lines are being read; undefined in a header or before the first file. */
  current: string | undefined;
  /** Between a `diff --git` line and the file's first hunk. */
  inHeader: boolean;
}

/** A `diff --git` line: a new file starts. Renames and binary files carry no ---/+++ lines, so names come from it too. */
function startFile(reading: DiffReading, line: string): void {
  const named = GIT_HEADER.exec(line);
  if (named?.[1] !== undefined && named[2] !== undefined) [named[1], named[2]].forEach((path) => reading.paths.add(path));
  reading.inHeader = true;
  reading.current = undefined;
}

/** A line of the file header (---, +++, index, mode lines), up to the first hunk. */
function readHeader(reading: DiffReading, line: string): void {
  const header = FILE_HEADER.exec(line) ?? OLD_FILE_HEADER.exec(line);
  if (header?.[1] !== undefined) reading.paths.add(header[1]);
  if (header?.[1] !== undefined && line.startsWith('+++')) reading.current = header[1];
  if (line.startsWith(HUNK_START)) reading.inHeader = false;
}

/**
 * Every path the unified diff changes (old and new names), and the lines it adds per path. File headers are read only
 * between a `diff --git` line and the file's first hunk, so an added line that looks like a header moves nothing.
 */
function readDiff(diff: string): DiffReading {
  const reading: DiffReading = { paths: new Set(), added: new Map(), current: undefined, inHeader: false };
  for (const line of diff.split('\n')) {
    if (line.startsWith(DIFF_START)) startFile(reading, line);
    else if (reading.inHeader) readHeader(reading, line);
    else if (reading.current !== undefined && line.startsWith('+')) reading.added.set(reading.current, [...(reading.added.get(reading.current) ?? []), line.slice(1)]);
  }
  return reading;
}

/** The high-risk categories the diff touches, each with the paths that put it there. */
export function riskCategories(diff: string): Array<{ category: RiskCategory; paths: string[] }> {
  const { paths, added } = readDiff(diff);
  const found: Array<{ category: RiskCategory; paths: string[] }> = [];
  for (const rule of PATH_RULES) {
    const hit = [...paths].filter((path) => rule.paths.some((entry) => matches(path, entry)));
    if (hit.length > 0) found.push({ category: rule.category, paths: hit });
  }
  if ((added.get(SCHEMA_FILE) ?? []).some((line) => DESTRUCTIVE_SQL.test(line))) found.push({ category: 'destructive data migration', paths: [SCHEMA_FILE] });
  return found;
}

export type RiskCategory = 'security core' | 'credential handling' | 'authority and untrusted content' | 'destructive data migration';

interface PathRule {
  category: RiskCategory;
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
      'src/coordinator/guarded-delivery.ts',
      'src/coordinator/side-branch.ts',
      'src/coordinator/workflow-triggers.ts',
      'src/infra-branches.ts',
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
      'src/ticket-starts.ts',
      'src/scheduler/auto-dispatch.ts',
      'src/scheduler/self-start-rule.ts',
      'src/scheduler/sensitivity-check.ts',
      'src/directives.ts',
      'src/owner-router.ts',
      'src/telegram.ts',
      'src/leon/persona.ts',
      'src/coordinator/prompt.ts',
      'src/coordinator/supervisor.ts',
      'src/config.ts',
      'config/projects.json',
    ],
  },
];

export const HIGH_RISK_PATHS: readonly string[] = PATH_RULES.flatMap((rule) => rule.paths);

const SCHEMA_FILE = 'src/store/db.ts';
export const DESTRUCTIVE_SQL = /\b(DROP\s+(TABLE|COLUMN|INDEX|VIEW|DATABASE|SCHEMA)|TRUNCATE|DELETE\s+FROM)\b/i;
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
  current: string | undefined;
  inHeader: boolean;
}

function startFile(reading: DiffReading, line: string): void {
  const named = GIT_HEADER.exec(line);
  if (named?.[1] !== undefined && named[2] !== undefined) [named[1], named[2]].forEach((path) => reading.paths.add(path));
  reading.inHeader = true;
  reading.current = undefined;
}

function readHeader(reading: DiffReading, line: string): void {
  const header = FILE_HEADER.exec(line) ?? OLD_FILE_HEADER.exec(line);
  if (header?.[1] !== undefined) reading.paths.add(header[1]);
  if (header?.[1] !== undefined && line.startsWith('+++')) reading.current = header[1];
  if (line.startsWith(HUNK_START)) reading.inHeader = false;
}

function addedIn(reading: DiffReading, path: string): string[] {
  const lines = reading.added.get(path) ?? [];
  reading.added.set(path, lines);
  return lines;
}

function readDiff(diff: string): DiffReading {
  const reading: DiffReading = { paths: new Set(), added: new Map(), current: undefined, inHeader: false };
  for (const line of diff.split('\n')) {
    if (line.startsWith(DIFF_START)) startFile(reading, line);
    else if (reading.inHeader) readHeader(reading, line);
    else if (reading.current !== undefined && line.startsWith('+')) addedIn(reading, reading.current).push(line.slice(1));
  }
  return reading;
}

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

export interface ChangedTest {
  name: string;
  path: string;
  isNew: boolean;
  excerpt: string;
}

export interface TestCommit {
  sha: string;
  at: string;
  ticket: string | undefined;
  linesAdded: number;
  linesRemoved: number;
  changed: ChangedTest[];
  cut: string[];
}

export const TEST_PATHS: readonly string[] = ['*.test.*', '*.spec.*', '*_test.go', '*_test.py', 'test_*.py'].map((glob) => `:(top,glob)**/${glob}`);
const LOG_ARGS: readonly string[] = [
  'log', '-p', '--unified=0', '--no-merges', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--format=%x1e%H%x1f%cI%x1f%s',
];

export function testLogArgs(since: string, until: string, ref: string): string[] {
  return [...LOG_ARGS, `--since=${since}`, `--until=${until}`, ref, '--', ...TEST_PATHS];
}

const TICKET = /\b[A-Z][A-Z0-9]*-\d+\b/;
const TICKETS_AND_PUNCTUATION = /\b[A-Z][A-Z0-9]*-\d+\b|[^\p{L}\p{N}]+/gu;
const TEST_NAME = /^\s*(?:(?:test|it)(?:\.\w+)*\(\s*(['"`])((?:\\.|(?!\1).)+)(?:\1|$)|(?:async )?def (test_\w+)|func (Test\w+))/;
const SAME_TEST_SHARE = 0.6;
const MAX_NAME_CHARS = 200;
const MAX_EXCERPT_CHARS = 1500;

function testNameIn(line: string): string | undefined {
  const match = TEST_NAME.exec(line);
  return (match?.[2]?.replace(/\\(['"`])/g, '$1') ?? match?.[3] ?? match?.[4])?.slice(0, MAX_NAME_CHARS);
}

function namesIn(lines: readonly string[]): string[] {
  return lines.flatMap((line) => testNameIn(line) ?? []);
}

function wordsOf(name: string): Set<string> {
  return new Set(name.replace(TICKETS_AND_PUNCTUATION, ' ').toLowerCase().trim().split(/\s+/));
}

function isSameTest(left: string, right: string): boolean {
  if (left === right) return true;
  const [a, b] = [wordsOf(left), wordsOf(right)];
  const shared = [...a].filter((word) => b.has(word)).length;
  return shared / new Set([...a, ...b]).size >= SAME_TEST_SHARE;
}

interface Hunk {
  within: string | undefined;
  lines: string[];
}

interface FileChange {
  path: string;
  deleted: boolean;
  hunks: Hunk[];
}

function fileChanges(patch: string): FileChange[] {
  return patch.split(/^diff --git /m).slice(1).map((section) => {
    const [header = '', ...parts] = section.split(/^(?=@@ )/m);
    const deleted = /^deleted file mode /m.test(header);
    return {
      deleted,
      path: (deleted ? /^--- a\/(.+)$/m : /^\+\+\+ b\/(.+)$/m).exec(header)?.[1] ?? '',
      hunks: parts.map((part) => {
        const [range = '', ...lines] = part.split('\n');
        return { within: testNameIn(range.replace(/^@@ [^@]*@@ ?/, '')), lines: lines.filter((line) => /^[+-]/.test(line)) };
      }),
    };
  });
}

function linesWith(sign: '+' | '-', files: readonly FileChange[]): string[] {
  return files.flatMap((file) => file.hunks.flatMap((hunk) => hunk.lines)).filter((line) => line.startsWith(sign)).map((line) => line.slice(1));
}

function linesByTest(hunk: Hunk): Array<[name: string, line: string]> {
  let current = namesIn(hunk.lines.map((line) => line.slice(1))).length > 0 ? undefined : hunk.within;
  return hunk.lines.flatMap((line): Array<[string, string]> => {
    const started = testNameIn(line.slice(1));
    if (started !== undefined) current = line.startsWith('+') ? started : undefined;
    return current !== undefined && /[\p{L}\p{N}]/u.test(line) ? [[current, line]] : [];
  });
}

function changedTests({ path, hunks }: FileChange, before: readonly string[]): ChangedTest[] {
  const tests = new Map<string, string[]>();
  for (const [name, line] of hunks.flatMap(linesByTest)) tests.set(name, [...(tests.get(name) ?? []), line]);
  const starts = new Set(namesIn(linesWith('+', [{ path, deleted: false, hunks }])));
  return [...tests].map(([name, lines]) => ({
    name, path, isNew: starts.has(name) && !before.some((old) => isSameTest(old, name)), excerpt: lines.join('\n').slice(0, MAX_EXCERPT_CHARS),
  }));
}

function commitOf(entry: string): TestCommit[] {
  const [head = '', ...body] = entry.split('\n');
  const [sha, at, subject = ''] = head.split('\x1f');
  if (sha === undefined || at === undefined) return [];
  const files = fileChanges(body.join('\n'));
  const [added, removed] = [linesWith('+', files), linesWith('-', files)];
  const [before, after] = [namesIn(removed), namesIn(added)];
  const kept = files.filter((file) => !file.deleted);
  return [{
    sha, at: new Date(at).toISOString(), ticket: TICKET.exec(subject)?.[0], linesAdded: added.length, linesRemoved: removed.length,
    changed: kept.flatMap((file) => changedTests(file, before)),
    cut: namesIn(linesWith('-', kept)).filter((name) => !after.some((now) => isSameTest(name, now))),
  }];
}

export function parseTestLog(log: string): TestCommit[] {
  return log.split('\x1e').slice(1).flatMap(commitOf);
}

import { deniedPatternRegExp } from '../coordinator/denied-paths.js';
import { isInstructionFileName, parseRawDiff } from '../coordinator/docs-guard.js';
import type { RawChange } from '../coordinator/docs-guard.js';

export const FACTORY_MAX_FILES = 10;
export const FACTORY_MAX_LINES = 400;

const PLAIN_MODE = '100644';
const ABSENT_MODE = '000000';
const BULLPEN_PROJECT = 'bullpen';

const EDITABLE_TESTS: readonly string[] = [
  'src/office/activity.test.ts',
  'src/office/snapshot-build.test.ts',
  'src/office/snapshot-schema.test.ts',
  'src/blog/check.test.ts',
  'src/blog/draft.test.ts',
  'web/office/state.test.ts',
  'web/office/summary.test.ts',
];

const NEW_FILE_PATTERNS: readonly string[] = ['src/**/*.test.ts', 'web/**/*.test.ts'];

const DOCS_NOTE_PATTERN = /^docs\/[^/]+\.md$/u;

const APPROVAL_LABEL = 'the approval code';
const START_LABEL = 'the code that decides what agents may start';
const TAP_FREE_LABEL = 'the tap-free list itself';

export const DECIDING_GROUP_LABELS: readonly string[] = [APPROVAL_LABEL, START_LABEL, TAP_FREE_LABEL];

export const NEVER_GROUPS: readonly { label: string; patterns: readonly string[] }[] = [
  {
    label: APPROVAL_LABEL,
    patterns: ['src/ticket-starts*', 'src/store/ticket-starts*', 'src/job-approval*', 'src/triage/**', 'src/prototypes/approval*', 'src/owner-commands*', 'src/owner-router*', 'src/hold-command*', 'src/holds*', 'src/store/holds*', 'src/scheduler/heartbeat*', 'src/ask-first-labels*', 'src/outside-answers*', 'src/ship-command*', 'src/plan-command*', 'src/live-override-command*', 'src/documents/review-rule*'],
  },
  {
    label: START_LABEL,
    patterns: ['src/dispatch-authority*', 'src/directives*', 'src/scheduler/auto-dispatch*', 'src/scheduler/self-start-rule*', 'src/scheduler/sensitivity-check*', 'src/trusted-start*', 'src/leon/**', 'src/usage/**'],
  },
  {
    label: 'the security or login code',
    patterns: ['src/creator-auth*', 'src/isolation*', 'src/untrusted*', 'src/web/**', 'src/telegram*', 'src/messaging/**', 'src/store/redact*', 'src/clients/workbench*', 'web/escape*', 'web/no-inner-html*', 'web/panels/chat*'],
  },
  {
    label: 'the password and secret code',
    patterns: ['src/secrets*', 'src/secret-shape*', 'src/workbench-token*', 'src/keg-token-presence*', 'src/rotation/**', 'src/prototypes/**'],
  },
  {
    label: 'the deploy code',
    patterns: ['src/selfdeploy/**', 'src/coordinator/**', 'src/clients/keg*', 'src/clients/github*', 'src/scheduler/push-health*', 'src/blog/publish*', 'src/office/snapshot-push*', 'keg.json', 'Dockerfile', '.dockerignore'],
  },
  { label: 'the build, CI or test rules', patterns: ['scripts/**', '.github/**', '**/tsconfig*.json'] },
  { label: 'the dependencies', patterns: ['**/package.json', '**/package-lock.json', '**/npm-shrinkwrap.json', '**/yarn.lock', '**/pnpm-lock.yaml', '**/*.lock'] },
  { label: TAP_FREE_LABEL, patterns: ['src/factory/**'] },
  {
    label: 'the agent instructions',
    patterns: ['.claude/**', '**/README*', 'docs/superpowers/**', 'docs/OPERATIONS*', 'src/memory/**', 'src/audit/**', 'src/lessons/**', 'config/**'],
  },
  { label: 'the entry points', patterns: ['src/main*', 'src/app*', 'src/config*'] },
];

const INSTRUCTIONS_LABEL = 'the agent instructions';
const SPECIAL_LABEL = 'a file git treats specially';

const NEVER_EXPRESSIONS = NEVER_GROUPS.map((group) => ({
  label: group.label,
  expressions: group.patterns.map((pattern) => new RegExp(deniedPatternRegExp(pattern).source, 'iu')),
}));
const NEW_FILE_EXPRESSIONS = NEW_FILE_PATTERNS.map((pattern) => deniedPatternRegExp(pattern));

const SKIP_PATTERN = /(?:^|[^a-z0-9_$])(?:skip|only|todo)(?![a-z0-9_$])/iu;

export interface NumstatEntry {
  path: string;
  added: number | undefined;
  removed: number | undefined;
}

export interface FactoryChange {
  walked: readonly RawChange[];
  net: readonly RawChange[];
  numstat: readonly NumstatEntry[];
  addedLines: ReadonlyMap<string, readonly string[]>;
}

export type FactoryVerdict =
  | { ok: true; paths: string[]; lines: number }
  | { ok: false; paths: string[]; reasons: string[]; offending: string[] };

export function hasFactoryAllowlist(project: string): boolean {
  return project === BULLPEN_PROJECT;
}

function neverLabel(path: string): string | undefined {
  const segments = path.split('/');
  if (segments.some((segment) => segment.startsWith('.'))) return SPECIAL_LABEL;
  if (isInstructionFileName(segments.at(-1) ?? '')) return INSTRUCTIONS_LABEL;
  return NEVER_EXPRESSIONS.find((group) => group.expressions.some((expression) => expression.test(path)))?.label;
}

function isDocsNote(path: string): boolean {
  return DOCS_NOTE_PATTERN.test(path);
}

function isAllowedPath(path: string, addedOnMain: boolean): boolean {
  if (EDITABLE_TESTS.includes(path)) return true;
  if (addedOnMain) return NEW_FILE_EXPRESSIONS.some((expression) => expression.test(path));
  return isDocsNote(path);
}

function changedPaths(change: FactoryChange): string[] {
  return [...new Set([...change.walked, ...change.net].map((entry) => entry.path))];
}

export function factoryVerdict(project: string, change: FactoryChange): FactoryVerdict {
  const paths = changedPaths(change);
  const reasons = new Set<string>();
  const offending = new Set<string>();
  const refuse = (reason: string, path?: string): void => {
    reasons.add(reason);
    if (path !== undefined) offending.add(path);
  };
  if (!hasFactoryAllowlist(project)) refuse(`${project} has no tap-free list`);
  if (paths.length === 0) refuse('it changed nothing');
  const addedOnMain = new Set(change.net.filter((entry) => entry.oldMode === ABSENT_MODE).map((entry) => entry.path));
  for (const path of paths) {
    const never = neverLabel(path);
    if (never !== undefined) refuse(`it changed ${never}`, path);
    else if (!isAllowedPath(path, addedOnMain.has(path))) refuse('it changed a file outside the tap-free list', path);
  }
  for (const entry of [...change.walked, ...change.net]) {
    if (entry.newMode === ABSENT_MODE) refuse('it deleted or renamed a file', entry.path);
    else if (entry.newMode !== PLAIN_MODE || (entry.oldMode !== PLAIN_MODE && entry.oldMode !== ABSENT_MODE)) refuse('it changed a file that is not plain text', entry.path);
  }
  let lines = 0;
  for (const entry of change.numstat) {
    if (entry.added === undefined || entry.removed === undefined) refuse('it changed a file that is not plain text', entry.path);
    else lines += entry.added + entry.removed;
  }
  const files = paths.length === 1 ? '1 file' : `${paths.length} files`;
  if (paths.length > FACTORY_MAX_FILES || lines > FACTORY_MAX_LINES) refuse(`it is too big (${files}, ${lines} lines; the limit is ${FACTORY_MAX_FILES} files and ${FACTORY_MAX_LINES} lines)`);
  for (const [path, added] of change.addedLines) {
    if (!isDocsNote(path) && added.some((line) => SKIP_PATTERN.test(line))) refuse('it skips or narrows tests', path);
  }
  if (reasons.size === 0) return { ok: true, paths, lines };
  return { ok: false, paths, reasons: [...reasons], offending: [...offending] };
}

export function parseNumstat(output: string): NumstatEntry[] {
  const entries: NumstatEntry[] = [];
  for (const record of output.split('\0')) {
    const match = /^\n*(-|\d+)\t(-|\d+)\t([\s\S]+)$/u.exec(record);
    if (match === null) continue;
    const count = (text: string | undefined): number | undefined => (text === undefined || text === '-' ? undefined : Number(text));
    entries.push({ path: match[3] ?? '', added: count(match[1]), removed: count(match[2]) });
  }
  return entries;
}

function addedLinesOf(patch: string): string[] {
  const lines = patch.split('\n');
  const firstHunk = lines.findIndex((line) => line.startsWith('@@'));
  return firstHunk < 0 ? [] : lines.slice(firstHunk).filter((line) => line.startsWith('+'));
}

export type FactoryGit = (args: string[], what: string) => Promise<string>;

const DIFF_FLAGS = ['--no-renames', '--no-ext-diff', '--no-textconv', '--no-color'];

export async function checkFactoryCommits(git: FactoryGit, project: string, mergeBase: string, commit: string): Promise<FactoryVerdict> {
  const base = mergeBase;
  const walked = parseRawDiff(await git(['log', '--raw', '-z', '--format=', '--no-abbrev', '-m', ...DIFF_FLAGS, `${base}..${commit}`], 'git log of the run\'s commits'));
  const net = parseRawDiff(await git(['diff', '--raw', '-z', '--no-abbrev', ...DIFF_FLAGS, base, commit], 'git diff of the run\'s commits'));
  const numstat = parseNumstat(await git(['diff', '--numstat', '-z', ...DIFF_FLAGS, base, commit], 'git diff --numstat of the run\'s commits'));
  const addedLines = new Map<string, string[]>();
  const paths = [...new Set([...walked, ...net].map((entry) => entry.path))];
  if (paths.length <= FACTORY_MAX_FILES) {
    for (const path of net.map((entry) => entry.path).filter((path) => !isDocsNote(path))) {
      addedLines.set(path, addedLinesOf(await git(['diff', '-U0', ...DIFF_FLAGS, base, commit, '--', `:(literal)${path}`], 'git diff of a changed file')));
    }
  }
  return factoryVerdict(project, { walked, net, numstat, addedLines });
}

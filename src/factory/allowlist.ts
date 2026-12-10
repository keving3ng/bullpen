import { deniedPatternRegExp } from '../coordinator/denied-paths.js';
import { isInstructionFileName, parseRawDiff } from '../coordinator/docs-guard.js';
import type { RawChange } from '../coordinator/docs-guard.js';

/**
 * BULLPEN-91 (Factory 2): the exact list of changes a Bullpen ticket Kevin created may make without his tap, the
 * list of the design (docs/superpowers/specs/2026-12-09-factory-2-tap-free-starts-design.md) that directive #32 asked
 * to build. Nothing here turns it on: Kevin confirms the live list and sends `/factory on` himself (design step 6).
 * The decision is made from the commits themselves, never from the ticket or the agent's word: every path any
 * commit touched (and the net diff) must be on the allowlist, none on the never list, and the rules below must hold.
 * Anything else stops unpushed and asks Kevin. Workbench and kegclaude have no list: everything there asks.
 *
 * This file, its check and the `/factory` switch are themselves on the never list (`src/factory/**`).
 *
 * A new test also has to fit scripts/test-budget.json, which is on the never list: a change that needs more room
 * fails its build and asks.
 */

/** At most this many files, and this many changed lines (added plus removed, git's own count). */
export const FACTORY_MAX_FILES = 10;
export const FACTORY_MAX_LINES = 400;

const PLAIN_MODE = '100644';
const ABSENT_MODE = '000000';
const BULLPEN_PROJECT = 'bullpen';

/** Existing tests of the office scene and the blog drafts: the only existing files a tap-free run may edit (besides docs notes). */
const EDITABLE_TESTS: readonly string[] = [
  'src/office/activity.test.ts',
  'src/office/snapshot-build.test.ts',
  'src/office/snapshot-schema.test.ts',
  'src/blog/check.test.ts',
  'src/blog/draft.test.ts',
  'web/office/state.test.ts',
  'web/office/summary.test.ts',
];

/** Where a new file may be added (it must not exist on main). Not fixtures: directive #32 names only tests. */
const NEW_FILE_PATTERNS: readonly string[] = ['src/**/*.test.ts', 'web/**/*.test.ts'];

/** Plain notes directly in docs/ (not below it), edited only: directive #32 allows editing them, not adding new ones. */
const DOCS_NOTE_PATTERN = /^docs\/[^/]+\.md$/u;

/**
 * Never allowed, whatever a later widening names (the never list always wins). Matched case-insensitively. Each
 * group's label is the plain reason Kevin reads ("it changed the deploy code").
 */
export const NEVER_GROUPS: readonly { label: string; patterns: readonly string[] }[] = [
  {
    label: 'the approval code',
    patterns: ['src/ticket-starts*', 'src/store/ticket-starts*', 'src/job-approval*', 'src/triage/**', 'src/prototypes/approval*', 'src/owner-commands*', 'src/owner-router*', 'src/hold-command*', 'src/holds*', 'src/store/holds*', 'src/scheduler/heartbeat*'],
  },
  {
    label: 'the code that decides what agents may start',
    patterns: ['src/dispatch-authority*', 'src/directives*', 'src/scheduler/auto-dispatch*', 'src/leon/**', 'src/usage/**'],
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
  { label: 'the tap-free list itself', patterns: ['src/factory/**'] },
  {
    label: 'the agent instructions',
    patterns: ['.claude/**', '**/README*', 'docs/superpowers/**', 'docs/OPERATIONS*', 'src/memory/**', 'src/audit/**', 'config/**'],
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

/**
 * A test line that may skip or narrow tests: any added line (outside docs notes) with the word `skip`, `only` or
 * `todo` in any form (`.skip`, `{ skip }`, `skip: true`, `['only']`, a comment). Broad on purpose: a false match
 * only asks Kevin. A computed name (`test['sk' + 'ip']`) gets past any text check, so `npm test` also fails when the
 * runner counts a skipped or todo test (scripts/run-tests.mjs); `.only` acts only under --test-only. Edits that weaken one of the named office or blog tests some other way (an early return, a
 * removed assert) are not caught; those tests guard no security, and a tap does not review the code either.
 */
const SKIP_PATTERN = /(?:^|[^a-z0-9_$])(?:skip|only|todo)(?![a-z0-9_$])/iu;

/** One file of `git diff --numstat`: added and removed line counts, undefined for a binary file. */
export interface NumstatEntry {
  path: string;
  added: number | undefined;
  removed: number | undefined;
}

/** What a run's commits changed, read from git by checkFactoryCommits. */
export interface FactoryChange {
  /** Every path change of every commit (`git log --raw -m --no-renames`). */
  walked: readonly RawChange[];
  /** The net diff from the merge base of main and the run's commit to that commit. */
  net: readonly RawChange[];
  numstat: readonly NumstatEntry[];
  /** Lines the net diff adds, per path (only for paths that are not docs notes). */
  addedLines: ReadonlyMap<string, readonly string[]>;
}

export type FactoryVerdict =
  | { ok: true; paths: string[]; lines: number }
  | { ok: false; paths: string[]; reasons: string[]; offending: string[] };

/** Whether the project has a tap-free list at all (today only Bullpen has one). */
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

/** The paths a change touched, distinct and in order. */
function changedPaths(change: FactoryChange): string[] {
  return [...new Set([...change.walked, ...change.net].map((entry) => entry.path))];
}

/**
 * Kevin's tap-free rules over what the commits changed: the plain reasons (deduplicated) the change must ask Kevin,
 * and the paths that caused them. Empty reasons: the change may be pushed without a tap.
 */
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

/** Parses `git diff --numstat -z --no-renames`: `added TAB removed TAB path NUL`, `-` counts for a binary file. */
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

/** The lines a `-U0` patch of one file adds: lines starting with `+` after the first hunk header (not the `+++` file header). */
function addedLinesOf(patch: string): string[] {
  const lines = patch.split('\n');
  const firstHunk = lines.findIndex((line) => line.startsWith('@@'));
  return firstHunk < 0 ? [] : lines.slice(firstHunk).filter((line) => line.startsWith('+'));
}

/** Runs git in the checked repository and returns stdout; throws when git fails. */
export type FactoryGit = (args: string[], what: string) => Promise<string>;

const DIFF_FLAGS = ['--no-renames', '--no-ext-diff', '--no-textconv', '--no-color'];

/**
 * Reads what the commits `mergeBase..commit` changed, from git in a repository Bullpen owns (never the run's
 * worktree), and applies Kevin's tap-free rules. `mergeBase` must be the merge base of main and `commit` (as
 * guarded-push.ts computes it), so changes main made since the run started never count as the run's. Throws when
 * git fails (the caller treats that as "ask Kevin").
 */
export async function checkFactoryCommits(git: FactoryGit, project: string, mergeBase: string, commit: string): Promise<FactoryVerdict> {
  const base = mergeBase;
  const walked = parseRawDiff(await git(['log', '--raw', '-z', '--format=', '--no-abbrev', '-m', ...DIFF_FLAGS, `${base}..${commit}`], 'git log of the run\'s commits'));
  const net = parseRawDiff(await git(['diff', '--raw', '-z', '--no-abbrev', ...DIFF_FLAGS, base, commit], 'git diff of the run\'s commits'));
  const numstat = parseNumstat(await git(['diff', '--numstat', '-z', ...DIFF_FLAGS, base, commit], 'git diff --numstat of the run\'s commits'));
  const addedLines = new Map<string, string[]>();
  const paths = [...new Set([...walked, ...net].map((entry) => entry.path))];
  // Within the size cap only: a bigger change already asks, and this bounds the number of git calls.
  if (paths.length <= FACTORY_MAX_FILES) {
    for (const path of net.map((entry) => entry.path).filter((path) => !isDocsNote(path))) {
      addedLines.set(path, addedLinesOf(await git(['diff', '-U0', ...DIFF_FLAGS, base, commit, '--', `:(literal)${path}`], 'git diff of a changed file')));
    }
  }
  return factoryVerdict(project, { walked, net, numstat, addedLines });
}

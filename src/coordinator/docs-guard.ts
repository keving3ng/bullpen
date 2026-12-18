/**
 * A docs project's coordinator may change documentation only. The prompt says so, but authority stays in
 * code: after the run, Bullpen lists every path changed by any commit on main during the run (and every other
 * branch or tag that changed) and turns the result into a block naming anything that is not documentation.
 * A docs project never deploys, so a violation can only reach the repo, where the block puts it in front of Kevin.
 */

/** File extensions that count as documentation anywhere in the repo (lower case, with the dot). */
export const DOC_EXTENSIONS: readonly string[] = ['.md', '.mdx', '.markdown', '.txt', '.rst', '.adoc'];

/** Image extensions that also count as documentation, but only under the top-level docs/ directory. */
/** SVG is left out: it can embed script. */
export const DOCS_IMAGE_EXTENSIONS: readonly string[] = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];

/** The top-level directory whose images and diagrams count as documentation. */
export const DOCS_DIRECTORY = 'docs';

/**
 * Files that instruct agents, matched by name (any case): CLAUDE.md, AGENTS.md, GEMINI.md, copilot-instructions.md,
 * CURSOR.md, WARP.md, WINDSURF.md, CLINE.md, CONVENTIONS.md
 * and variants such as CLAUDE.local.md, agents.override.md or CLAUDE.rst, whatever the extension. Never a docs change.
 */
const INSTRUCTION_FILE_PATTERN = /^(claude|agents|agent|gemini|copilot|cursor|warp|windsurf|cline|conventions)[^/]*$/;

/** `.txt` files that are build or dependency inputs, not documentation. */
const BUILD_INPUT_TXT_PATTERN = /requirements|constraints|^cmakelists\.txt$/;
/** Directories whose files are build or dependency inputs. */
const BUILD_INPUT_DIRECTORIES: readonly string[] = ['requirements', 'constraints'];

/** At most this many offending paths or refs are named in the block reason. */
export const MAX_NAMED_PATHS = 10;

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0) return '';
  return fileName.slice(dot).toLowerCase();
}

/** Dot directories (.github, .claude, .vscode ...) hold tooling, CI or agent configuration. */
function isInDotDirectory(directories: readonly string[]): boolean {
  return directories.some((segment) => segment.startsWith('.'));
}

/** Whether a file name (any case, any extension) is one agents load as instructions, such as CLAUDE.md or agents.override.md. */
export function isInstructionFileName(fileName: string): boolean {
  return INSTRUCTION_FILE_PATTERN.test(fileName.toLowerCase());
}

function isExcludedFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (isInstructionFileName(lower)) return true;
  return lower.endsWith('.txt') && BUILD_INPUT_TXT_PATTERN.test(lower);
}

function isInBuildInputDirectory(directories: readonly string[]): boolean {
  return directories.some((segment) => BUILD_INPUT_DIRECTORIES.includes(segment.toLowerCase()));
}

/** True for a repo-relative path a docs coordinator may change. */
export function isDocPath(path: string): boolean {
  const segments = path.split('/');
  const fileName = segments.at(-1) ?? '';
  const directories = segments.slice(0, -1);
  if (fileName === '' || isInDotDirectory(directories) || isInBuildInputDirectory(directories) || isExcludedFile(fileName)) return false;
  const extension = extensionOf(fileName);
  if (DOC_EXTENSIONS.includes(extension)) return true;
  return directories[0] === DOCS_DIRECTORY && DOCS_IMAGE_EXTENSIONS.includes(extension);
}

/** One changed path from `git diff-tree -r --raw -z`, with its old and new file modes. */
export interface RawChange {
  path: string;
  oldMode: string;
  newMode: string;
}

/** Modes a docs change may have on either side: a regular non-executable file, or absent (added or deleted). */
const ALLOWED_MODES: readonly string[] = ['100644', '000000'];

/**
 * Parses `git log --raw -z --no-renames --format=` (or `git diff-tree -r --raw -z --no-renames`) output: records of
 * `:old new oldsha newsha status NUL path NUL`, with stray separators between commits skipped.
 */
export function parseRawDiff(output: string): RawChange[] {
  const fields = output.split('\0');
  const changes: RawChange[] = [];
  let index = 0;
  while (index < fields.length) {
    const header = (fields[index] ?? '').replace(/^\n+/, '');
    const path = fields[index + 1] ?? '';
    if (!header.startsWith(':') || path === '') {
      index += 1;
      continue;
    }
    const [oldMode, newMode] = header.slice(1).split(' ');
    changes.push({ path, oldMode: oldMode ?? '', newMode: newMode ?? '' });
    index += 2;
  }
  return changes;
}

/** BULLPEN-175: modes a granted code change may have: a regular file, an executable one, or absent. Never a symlink or submodule. */
const GRANTED_MODES: readonly string[] = ['100644', '100755', '000000'];
/** At most this many paths a ticket names are granted. */
export const MAX_GRANTED_PATHS = 20;
/** A repo-relative path: no leading slash or dash, no URL scheme; dot segments are refused by hasDotSegment. */
const RELATIVE_PATH = /^[A-Za-z0-9_.][A-Za-z0-9_.\-]*(?:\/[A-Za-z0-9_.\-]+)*\/?$/;

/**
 * BULLPEN-175: true for `.`, `..` or any hidden file or directory (`.claude/`, `.github/`, `.husky/`, `.env`): agent
 * settings and hooks, CI and git hooks are never granted, whatever the ticket names.
 */
function hasDotSegment(path: string): boolean {
  return path.replace(/\/+$/, '').split('/').some((segment) => segment.startsWith('.'));
}

function asNamedPath(token: string, quoted: boolean): string | undefined {
  const path = token.replace(/^[("'<[]+|[)"'>\],;:.!?]+$/g, '');
  if (!RELATIVE_PATH.test(path) || hasDotSegment(path)) return undefined;
  if (quoted) return path.includes('/') || path.includes('.') ? path : undefined;
  // Unquoted, only a token that plainly is a path: a directory ending in / or a file with an extension under a directory.
  return path.includes('/') && (path.endsWith('/') || /\.[A-Za-z0-9]{1,8}$/.test(path)) ? path : undefined;
}

/**
 * BULLPEN-175: the repo-relative files and directories a ticket's text names (in backticks, or as plain tokens such as
 * `hooks/guard.py` or `hooks/`), deduplicated, at most MAX_GRANTED_PATHS. A code-run grant is limited to them.
 */
export function namedPaths(text: string): string[] {
  const found: string[] = [];
  const quoted = [...text.matchAll(/`([^`\s]+)`/g)].map((match) => asNamedPath(match[1] ?? '', true));
  const plain = text.replace(/`[^`]*`/g, ' ').split(/\s+/).map((token) => asNamedPath(token, false));
  for (const path of [...quoted, ...plain]) if (path !== undefined && !found.includes(path)) found.push(path);
  return found.slice(0, MAX_GRANTED_PATHS);
}

/** True for a path a code-run grant covers: a named file, or a file under a named directory; never an agent instruction file or a hidden path. */
export function isGrantedPath(path: string, granted: readonly string[]): boolean {
  if (isInstructionFileName(path.split('/').at(-1) ?? '') || hasDotSegment(path)) return false;
  return granted.some((entry) => {
    const named = entry.replace(/\/+$/, '');
    return path === named || path.startsWith(`${named}/`);
  });
}

/**
 * The changes a docs run may not make, as labels for the block reason: a path that is not documentation, or a
 * documentation path whose mode is not a plain file (a symlink, submodule or executable could point anywhere).
 * BULLPEN-175: a run holding Kevin's code-run grant may also change `granted` paths (isGrantedPath, GRANTED_MODES).
 */
export function nonDocChanges(changes: readonly RawChange[], granted: readonly string[] = []): string[] {
  const offending: string[] = [];
  for (const change of changes) {
    if (isGrantedPath(change.path, granted) && GRANTED_MODES.includes(change.oldMode) && GRANTED_MODES.includes(change.newMode)) continue;
    if (!isDocPath(change.path)) offending.push(change.path);
    else if (!ALLOWED_MODES.includes(change.oldMode) || !ALLOWED_MODES.includes(change.newMode)) offending.push(`${change.path} (mode ${change.newMode})`);
  }
  return offending;
}

/** Parses `git ls-remote` output into ref name -> object id. */
export function parseLsRemote(output: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of output.split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (sha !== undefined && ref !== undefined && sha.length > 0) refs.set(ref, sha);
  }
  return refs;
}

/**
 * Refs no push can move on their own: `HEAD` (the symref that follows the default branch, so it moves with main)
 * and GitHub's read-only pull request refs, which change when anyone updates a pull request.
 */
function isIgnoredRef(ref: string): boolean {
  return ref === 'HEAD' || ref.startsWith('refs/pull/');
}

/** Refs other than `mainRef` (and HEAD or pull request refs) that were created, moved or deleted between the two listings, sorted. */
export function changedOtherRefs(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>, mainRef: string): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((ref) => ref !== mainRef && !isIgnoredRef(ref) && before.get(ref) !== after.get(ref)).sort();
}

function namedList(items: readonly string[]): string {
  const named = items.slice(0, MAX_NAMED_PATHS).join(', ');
  const more = items.length > MAX_NAMED_PATHS ? ` and ${items.length - MAX_NAMED_PATHS} more` : '';
  return `${named}${more}`;
}

/** The block reason for a docs run that changed non-documentation paths. */
export function docsViolationReason(offending: readonly string[]): string {
  return `docs project: main changed paths that are not documentation during the run (${namedList(offending)}); review and revert them on main if they are not wanted`;
}

/** The block reason for a docs run during which other branches or tags changed. */
export function docsOtherRefsReason(refs: readonly string[]): string {
  return `docs project: refs other than main changed during the run (${namedList(refs)}); review them on GitHub`;
}

/**
 * The block reason for a protected docs project (kegclaude: Markdown Kevin's agents load as instructions) whose main
 * changed. Whether a text grants agents more than it should cannot be checked mechanically, so every such change
 * waits for Kevin's review.
 */
export function protectedDocsReviewReason(project: string, base: string, head: string, paths: readonly string[]): string {
  return `protected docs project ${project}: main changed ${namedList(paths)} (${base.slice(0, 12)}..${head.slice(0, 12)}); Kevin must review the change, since agents load these files as instructions, and revert it on main if it is not wanted`;
}

/**
 * The note for what changed on the remote between a docs project's last check and this run's start: not this
 * run's doing (a push from outside Bullpen, or from a coordinator process that outlived its run).
 */
export function docsGapNote(paths: readonly string[], refs: readonly string[], error?: string): string {
  if (error !== undefined) return `since Bullpen's last docs check, Bullpen could not check what changed on the repo: ${error}`;
  const parts = [paths.length > 0 ? `main changed ${namedList(paths)}` : '', refs.length > 0 ? `refs changed (${namedList(refs)})` : ''].filter((part) => part !== '');
  return `since Bullpen's last docs check (a push from outside Bullpen or from a leftover coordinator), ${parts.join(' and ')}; Kevin should review it`;
}

/** The block reason when Bullpen could not list what changed, so docs-only could not be checked. */
export function docsUncheckedReason(message: string): string {
  return `docs project: could not check that only documentation changed on main: ${message}`;
}

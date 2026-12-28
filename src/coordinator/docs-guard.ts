import { repoSlugOf, slugText } from '../clients/github-pulls.js';

export const DOC_EXTENSIONS: readonly string[] = ['.md', '.mdx', '.markdown', '.txt', '.rst', '.adoc'];

export const DOCS_IMAGE_EXTENSIONS: readonly string[] = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];

export const DOCS_DIRECTORY = 'docs';

const INSTRUCTION_FILE_PATTERN = /^(claude|agents|agent|gemini|copilot|cursor|warp|windsurf|cline|conventions)[^/]*$/;

const BUILD_INPUT_TXT_PATTERN = /requirements|constraints|^cmakelists\.txt$/;
const BUILD_INPUT_DIRECTORIES: readonly string[] = ['requirements', 'constraints'];

export const MAX_NAMED_PATHS = 10;

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0) return '';
  return fileName.slice(dot).toLowerCase();
}

function isInDotDirectory(directories: readonly string[]): boolean {
  return directories.some((segment) => segment.startsWith('.'));
}

export function isInstructionFileName(fileName: string): boolean {
  return INSTRUCTION_FILE_PATTERN.test(fileName.toLowerCase());
}

const ENTRY_POINT_FILE_PATTERN = /^(claude|agents|agent|gemini)[^/]*$/;
const MARKDOWN_EXTENSIONS: readonly string[] = ['.md', '.mdx', '.markdown'];

function isExcludedFile(fileName: string, reviewed: boolean): boolean {
  const lower = fileName.toLowerCase();
  if (isInstructionFileName(lower)) return !reviewed || ENTRY_POINT_FILE_PATTERN.test(lower) || !MARKDOWN_EXTENSIONS.includes(extensionOf(lower));
  return lower.endsWith('.txt') && BUILD_INPUT_TXT_PATTERN.test(lower);
}

function isInBuildInputDirectory(directories: readonly string[]): boolean {
  return directories.some((segment) => BUILD_INPUT_DIRECTORIES.includes(segment.toLowerCase()));
}

export function isDocPath(path: string, reviewed = false): boolean {
  const segments = path.split('/');
  const fileName = segments.at(-1) ?? '';
  const directories = segments.slice(0, -1);
  if (fileName === '' || isInDotDirectory(directories) || isInBuildInputDirectory(directories) || isExcludedFile(fileName, reviewed)) return false;
  const extension = extensionOf(fileName);
  if (DOC_EXTENSIONS.includes(extension)) return true;
  return directories[0] === DOCS_DIRECTORY && DOCS_IMAGE_EXTENSIONS.includes(extension);
}

export interface RawChange {
  path: string;
  oldMode: string;
  newMode: string;
}

const ALLOWED_MODES: readonly string[] = ['100644', '000000'];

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

export function nonDocChanges(changes: readonly RawChange[], reviewed = false): string[] {
  const offending: string[] = [];
  for (const change of changes) {
    if (!isDocPath(change.path, reviewed)) offending.push(change.path);
    else if (!ALLOWED_MODES.includes(change.oldMode) || !ALLOWED_MODES.includes(change.newMode)) offending.push(`${change.path} (mode ${change.newMode})`);
  }
  return offending;
}

export function parseLsRemote(output: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of output.split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (sha !== undefined && ref !== undefined && sha.length > 0) refs.set(ref, sha);
  }
  return refs;
}

function isIgnoredRef(ref: string): boolean {
  return ref === 'HEAD' || ref.startsWith('refs/pull/');
}

export function changedOtherRefs(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>, mainRef: string): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((ref) => ref !== mainRef && !isIgnoredRef(ref) && before.get(ref) !== after.get(ref)).sort();
}

function namedList(items: readonly string[]): string {
  const named = items.slice(0, MAX_NAMED_PATHS).join(', ');
  const more = items.length > MAX_NAMED_PATHS ? ` and ${items.length - MAX_NAMED_PATHS} more` : '';
  return `${named}${more}`;
}

export function docsViolationReason(offending: readonly string[]): string {
  return `docs project: main changed paths that are not documentation during the run (${namedList(offending)}); review and revert them on main if they are not wanted`;
}

export function docsOtherRefsReason(refs: readonly string[]): string {
  return `docs project: refs other than main changed during the run (${namedList(refs)}); review them on GitHub`;
}

export function protectedDocsReviewReason(project: string, base: string, head: string, paths: readonly string[]): string {
  return `protected docs project ${project}: main changed ${namedList(paths)} (${base.slice(0, 12)}..${head.slice(0, 12)}); Kevin must review the change, since agents load these files as instructions, and revert it on main if it is not wanted`;
}

export function docsGapNote(paths: readonly string[], refs: readonly string[], error?: string): string {
  if (error !== undefined) return `since Bullpen's last docs check, Bullpen could not check what changed on the repo: ${error}`;
  const parts = [paths.length > 0 ? `main changed ${namedList(paths)}` : '', refs.length > 0 ? `refs changed (${namedList(refs)})` : ''].filter((part) => part !== '');
  return `since Bullpen's last docs check (a push from outside Bullpen or from a leftover coordinator), ${parts.join(' and ')}; Kevin should review it`;
}

export interface DocsGapFacts {
  project: string;
  repo: string;
  paths: number;
  refs: number;
  instructions: boolean;
  base: string | undefined;
  head: string | undefined;
}

function counted(count: number, one: string, many: string): string {
  return count === 1 ? `1 ${one}` : `${count} ${many}`;
}

export function docsGapNotice(facts: DocsGapFacts): string {
  const files = facts.paths > 0 ? [`- ${counted(facts.paths, 'file', 'files')} changed on main${facts.instructions ? ', including instructions agents load at startup' : ''}.`] : [];
  const refs = facts.refs > 0 ? [`- ${counted(facts.refs, 'other branch or tag', 'other branches or tags')} changed.`] : [];
  const slug = repoSlugOf(facts.repo);
  const link = files.length > 0 && slug !== undefined ? [`- See the change: https://github.com/${slugText(slug)}/compare/${facts.base}...${facts.head}`] : [];
  return [
    `The ${facts.project} docs changed outside a Bullpen docs run.`,
    '',
    ...files,
    ...refs,
    '- Bullpen did not revert anything.',
    '- Worth a look if neither you nor your own agents made this change.',
    ...link,
  ].join('\n');
}

export function docsUncheckedReason(message: string): string {
  return `docs project: could not check that only documentation changed on main: ${message}`;
}

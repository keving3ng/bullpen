/**
 * BULLPEN-79: Kevin does not read file names, paths or commit hashes ("they mean nothing to me"). Every notice
 * passes through `plainRefs` on its way to Telegram, so text a coordinator, reviewer, Keg or Leon wrote cannot
 * carry them either: a file or path becomes "a file" (a list of them "3 files"), a folder "a folder", and a
 * commit hash or hash range is dropped (Keg ids of the same shape too: Kevin approves in keg-stamper, not by id).
 * Links (http/https, or a domain with a path) are kept whole: the /web address and keg-stamper's
 * address are links Kevin taps. Bot commands (/hold, /approve 12) are kept: one leading-slash word is not a path.
 */

const LINK = /(\bhttps?:\/\/\S+)/;
const FILE_MARK = '\u0001';
const FOLDER_MARK = '\u0002';
/** Where a hash was dropped, until `tidy` takes out the word it leaves hanging. */
const DROP_MARK = '\u0003';

/** Extensions that make a bare word a file name ("README.md"). Kept to file types, so "kgeng.dev" or "t.me" stay. */
const FILE_EXTENSIONS = [
  'md', 'mdx', 'ts', 'tsx', 'mts', 'cts', 'js', 'mjs', 'cjs', 'jsx', 'json', 'jsonl', 'yml', 'yaml', 'toml', 'sh', 'bash',
  'py', 'go', 'rs', 'rb', 'java', 'kt', 'swift', 'cpp', 'hpp', 'css', 'scss', 'html', 'htm', 'sql', 'txt', 'lock', 'log',
  'conf', 'cfg', 'ini', 'xml', 'csv', 'db', 'sqlite', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'pdf', 'zip', 'tar', 'gz', 'tgz',
  'patch', 'diff', 'env', 'service', 'tsbuildinfo', 'c', 'h', 'cc', 'cs', 'php', 'lua', 'dart', 'scala', 'zig',
];
/** BULLPEN-87: top-level folders that make "src/leon" a path, though it has no extension and only two parts. */
const CODE_FOLDERS = new Set([
  'src', 'lib', 'dist', 'build', 'test', 'tests', 'docs', 'doc', 'scripts', 'bin', 'app', 'apps', 'packages', 'node_modules', 'public',
  'config', 'vendor', 'internal', 'cmd', 'pkg', 'assets', 'components', 'pages', 'utils', 'services', 'functions', 'migrations', 'static', 'templates', 'types', 'hooks',
]);
/** Product names that look like file names. */
const NOT_FILES = new Set(['node.js', 'next.js', 'nuxt.js', 'vue.js', 'deno.js', 'express.js', 'three.js', 'd3.js', 'chart.js']);
const BARE_FILE = new RegExp(`(?<![\\w/.@~-])[\\w@+-][\\w.@+-]*\\.(?:${FILE_EXTENSIONS.join('|')})(?![\\w-])`, 'gi');
const NAMED_FILE = /(?<![\w/.@~-])(?:Dockerfile|Makefile|Procfile|\.env|\.gitignore|\.dockerignore|\.npmrc|\.nvmrc)(?![\w-])/g;
/** Anything with a slash between path characters; `pathKind` decides whether it is really a path. */
const SLASHED = /(?<![\w/.@~*+-])(?:~|\.{1,2})?\/?(?:[\w.@*+-]+\/)+[\w.@*+-]*/g;
/** "app.ts:42" or "app.ts:42:7": the line number goes with the file. */
const LINE_NUMBER = /(?<=[\u0001\u0002])(?::\d+)+/g;
/** A single-segment absolute path ("/data") is told from a bot command ("/hold") by the usual filesystem roots. */
const ROOT_FOLDER = /(?<![\w/.~@-])\/(?:data|tmp|etc|usr|var|home|root|opt|srv|mnt|proc|sys|dev|run|bin|lib|app|workspace)(?![\w/-])/g;
/** Two hashes joined by a slash ("abc1234/def5678"): each is one, so both are dropped. */
const HASH_PAIR = /(?<![\w./-])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\/(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![\w/-])/g;
const HASH_RANGE = /(?<![\w./-])[0-9a-f]{7,40}\.{2,3}[0-9a-f]{7,40}(?![\w/-])/g;
/** 7 to 40 lower-case hex characters with at least one digit and one letter ("deadbeef" or "2026120" stay); not a bot command's argument. */
const HASH = /(?<![\w./-])(?<!(?:^|\s)\/[a-z]+ )(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![\w/-])/g;
const EXTENSION = new RegExp(`\\.(?:${FILE_EXTENSIONS.join('|')})$`, 'i');

/** 'file', 'folder', or undefined for "and/or", "24/7", "12/07/2026", "P0/P1/P2", "/hold" and "Keg/jonas-config". */
function pathKind(token: string): 'file' | 'folder' | undefined {
  const segments = token.split('/').filter((segment) => segment !== '' && segment !== '~' && segment !== '.' && segment !== '..');
  if (segments.length === 0 || segments.every((segment) => /^P?\d+$/.test(segment))) return undefined;
  const kind = token.endsWith('/') ? 'folder' : 'file';
  if (/^(?:~|\.{1,2})\//.test(token)) return kind;
  // A link written without its scheme ("kgeng.dev/web/login") is an address, not a file.
  const first = segments[0] ?? '';
  if (!token.startsWith('/') && /^[\w-]+(?:\.[\w-]+)+$/.test(first) && !EXTENSION.test(first)) return undefined;
  if (segments.length >= 2 && token.startsWith('/')) return kind;
  if (segments.length >= 2 && CODE_FOLDERS.has(first.toLowerCase())) return kind;
  // "yes/no/maybe" and "iOS/Android/web" are lists of words: a longer relative path needs a dot, underscore or hyphen in it.
  if (segments.length >= 3 && segments.some((segment) => /[._-]/.test(segment))) return kind;
  if (EXTENSION.test(token) || token.endsWith('/') || token.includes('*')) return kind;
  return undefined;
}

function count(marks: string, mark: string): number {
  return [...marks].filter((char) => char === mark).length;
}

/** A run of marks ("a, b and c") becomes one plain count. */
function describe(run: string): string {
  const files = count(run, FILE_MARK);
  if (files === 0) {
    const folders = count(run, FOLDER_MARK);
    return folders === 1 ? 'a folder' : `${folders} folders`;
  }
  const total = files + count(run, FOLDER_MARK);
  return total === 1 ? 'a file' : `${total} files`;
}

const MARK_RUN = /[\u0001\u0002](?:(?:\s*,\s*|\s+(?:and|or|&)\s+|\s+)[\u0001\u0002])*/g;

function stripPart(part: string): string {
  return part
    .replace(HASH_PAIR, DROP_MARK)
    .replace(HASH_RANGE, DROP_MARK)
    .replace(SLASHED, (match) => {
      // A sentence's full stop is not part of the path.
      const token = match.replace(/\.+$/, '');
      const kind = pathKind(token);
      if (kind === undefined) return match;
      return `${kind === 'folder' ? FOLDER_MARK : FILE_MARK}${match.slice(token.length)}`;
    })
    .replace(BARE_FILE, (token) => (NOT_FILES.has(token.toLowerCase()) ? token : FILE_MARK))
    .replace(NAMED_FILE, FILE_MARK)
    .replace(ROOT_FOLDER, FOLDER_MARK)
    .replace(LINE_NUMBER, '')
    .replace(HASH, DROP_MARK)
    // Inline code that held only files or a hash loses its backticks; a ``` fence is left alone.
    .replace(/(?<!`)`([\u0001\u0002\u0003\s,]*)`(?!`)/g, '$1')
    .replace(MARK_RUN, describe);
}

/** Words left hanging when what followed them was dropped ("fixed at commit." becomes "fixed."). */
const DANGLING = /(?<=\S)\s+(?:(?:at|in|of|on|from|to|by|since)\s+)?(?:(?:commit|range)\s+)?(?:at|in|of|on|from|to|by|since)?\s*\u0003(?=\s*(?:[,.;:!?)]|$))/gi;

/** Tidies a line something was taken out of: empty brackets, dangling words, doubled spaces, a space before punctuation. */
function tidy(line: string): string {
  return line
    // Whitespace runs go first: the patterns below would take minutes on a very long one.
    .replace(/(?<=\S)\s{2,}/g, ' ')
    .replace(DANGLING, '')
    .replace(/\u0003/g, '')
    .replace(/\s?(?:\(\s*\)|\[\s*\])/g, '')
    .replace(/(?<=\S) {2,}/g, ' ')
    .replace(/ (?=[,.;:!?)])/g, '')
    .replace(/(?<=\S)\s+$/, '');
}

/**
 * A blocker reason's "Details:" section is for Workbench, not Kevin (see the coordinator prompt). It starts at a
 * line beginning "Details:" (capital D, as the prompt asks) and ends at a blank line or a "Decision:" or
 * "Action:" line, which Kevin must still see.
 */
/** What is sent when nothing plain is left. */
const NOTHING_LEFT = 'Bullpen has an update with only technical details; they are in Workbench.';
const DETAILS_START = /^[ \t]*Details:/;
const DETAILS_END = /^[ \t]*(?:$|Decision:|Action:)/;
/** A reason flattened to one line: "Details:" after a full sentence, to the end of the line. */
const INLINE_DETAILS = /(?<=[.!?])[ \t]+Details:.*$/;

/**
 * Text with file names, paths and commit hashes replaced by plain words (see the file comment). "Details:"
 * sections are dropped. Code blocks get no exception: a log a coordinator fenced must not carry paths either.
 */
export function plainRefs(text: string): string {
  const out: string[] = [];
  let inDetails = false;
  for (const line of text.split('\n')) {
    if (inDetails && !DETAILS_END.test(line)) continue;
    inDetails = DETAILS_START.test(line);
    if (inDetails) continue;
    const summary = line.replace(INLINE_DETAILS, '');
    const stripped = summary.split(LINK).map((part, index) => (index % 2 === 1 ? part : stripPart(part))).join('');
    out.push(stripped === line ? line : tidy(stripped));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

/** plainRefs for a whole message. Telegram refuses an empty one: text that was all details, paths or hashes still says something. */
export function plainMessage(text: string): string {
  const plain = plainRefs(text);
  return plain.trim() === '' && text.trim() !== '' ? NOTHING_LEFT : plain;
}

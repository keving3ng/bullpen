import { collapseBlankLines } from './phone-format.js';

const LINK = /(\bhttps?:\/\/\S+)/;
const FILE_MARK = '\u0001';
const FOLDER_MARK = '\u0002';
const DROP_MARK = '\u0003';

const FILE_EXTENSIONS = [
  'md', 'mdx', 'ts', 'tsx', 'mts', 'cts', 'js', 'mjs', 'cjs', 'jsx', 'json', 'jsonl', 'yml', 'yaml', 'toml', 'sh', 'bash',
  'py', 'go', 'rs', 'rb', 'java', 'kt', 'swift', 'cpp', 'hpp', 'css', 'scss', 'html', 'htm', 'sql', 'txt', 'lock', 'log',
  'conf', 'cfg', 'ini', 'xml', 'csv', 'db', 'sqlite', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'pdf', 'zip', 'tar', 'gz', 'tgz',
  'patch', 'diff', 'env', 'service', 'tsbuildinfo', 'c', 'h', 'cc', 'cs', 'php', 'lua', 'dart', 'scala', 'zig',
];
const CODE_FOLDERS = new Set([
  'src', 'lib', 'dist', 'build', 'test', 'tests', 'docs', 'doc', 'scripts', 'bin', 'app', 'apps', 'packages', 'node_modules', 'public',
  'config', 'vendor', 'internal', 'cmd', 'pkg', 'assets', 'components', 'pages', 'utils', 'services', 'functions', 'migrations', 'static', 'templates', 'types', 'hooks',
]);
const NOT_FILES = new Set(['node.js', 'next.js', 'nuxt.js', 'vue.js', 'deno.js', 'express.js', 'three.js', 'd3.js', 'chart.js']);
const BARE_FILE = new RegExp(`(?<![\\w/.@~-])[\\w@+-][\\w.@+-]*\\.(?:${FILE_EXTENSIONS.join('|')})(?![\\w-])`, 'gi');
const NAMED_FILE = /(?<![\w/.@~-])(?:Dockerfile|Makefile|Procfile|\.env|\.gitignore|\.dockerignore|\.npmrc|\.nvmrc)(?![\w-])/g;
const SLASHED = /(?<![\w/.@~*+-])(?:~|\.{1,2})?\/?(?:[\w.@*+-]+\/)+[\w.@*+-]*/g;
const LINE_NUMBER = /(?<=[\u0001\u0002])(?::\d+)+/g;
const ROOT_FOLDER = /(?<![\w/.~@-])\/(?:data|tmp|etc|usr|var|home|root|opt|srv|mnt|proc|sys|dev|run|bin|lib|app|workspace)(?![\w/-])/g;
const HASH_PAIR = /(?<![\w./-])(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\/(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![\w/-])/g;
const HASH_RANGE = /(?<![\w./-])[0-9a-f]{7,40}\.{2,3}[0-9a-f]{7,40}(?![\w/-])/g;
const HASH = /(?<![\w./-])(?<!(?:^|\s)\/[a-z]+ )(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}(?![\w/-])/g;
const EXTENSION = new RegExp(`\\.(?:${FILE_EXTENSIONS.join('|')})$`, 'i');

function pathKind(token: string): 'file' | 'folder' | undefined {
  const segments = token.split('/').filter((segment) => segment !== '' && segment !== '~' && segment !== '.' && segment !== '..');
  if (segments.length === 0 || segments.every((segment) => /^P?\d+$/.test(segment))) return undefined;
  const kind = token.endsWith('/') ? 'folder' : 'file';
  if (/^(?:~|\.{1,2})\//.test(token)) return kind;
  const first = segments[0] ?? '';
  if (!token.startsWith('/') && /^[\w-]+(?:\.[\w-]+)+$/.test(first) && !EXTENSION.test(first)) return undefined;
  if (segments.length >= 2 && token.startsWith('/')) return kind;
  if (segments.length >= 2 && CODE_FOLDERS.has(first.toLowerCase())) return kind;
  if (segments.length >= 3 && segments.some((segment) => /[._-]/.test(segment))) return kind;
  if (EXTENSION.test(token) || token.endsWith('/') || token.includes('*')) return kind;
  return undefined;
}

function count(marks: string, mark: string): number {
  return [...marks].filter((char) => char === mark).length;
}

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
    .replace(/(?<!`)`([\u0001\u0002\u0003\s,]*)`(?!`)/g, '$1')
    .replace(MARK_RUN, describe);
}

const DANGLING = /(?<=\S)\s+(?:(?:at|in|of|on|from|to|by|since)\s+)?(?:(?:commit|range)\s+)?(?:at|in|of|on|from|to|by|since)?\s*\u0003(?=\s*(?:[,.;:!?)]|$))/gi;

function tidy(line: string): string {
  return line
    .replace(/(?<=\S)\s{2,}/g, ' ')
    .replace(DANGLING, '')
    .replace(/\u0003/g, '')
    .replace(/\s?(?:\(\s*\)|\[\s*\])/g, '')
    .replace(/(?<=\S) {2,}/g, ' ')
    .replace(/ (?=[,.;:!?)])/g, '')
    .replace(/(?<=\S)\s+$/, '');
}

const NOTHING_LEFT = 'Bullpen has an update with only technical details; they are in Workbench.';
const DETAILS_START = /^[ \t]*Details:(?!.*(?<!GitHub)[ \t](?:Decision|Action):)/;
const DETAILS_END = /^[ \t]*(?:$|Decision:|Action:)/;
const INLINE_DETAILS = /(?<=[.!?])[ \t]+Details:.*?(?=(?<!GitHub)[ \t](?:Decision|Action):|$)|^[ \t]*Details:.*?(?<!GitHub)[ \t](?=(?:Decision|Action):)/;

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
  return collapseBlankLines(out.join('\n')).trimEnd();
}

export function plainMessage(text: string): string {
  const plain = plainRefs(text);
  return plain.trim() === '' && text.trim() !== '' ? NOTHING_LEFT : plain;
}

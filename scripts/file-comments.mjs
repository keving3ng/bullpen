import { readFileSync, readdirSync } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';

const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.git', '.superpowers']);
const HASH_LINE = /^\s*#/;
const HASH_AFTER_CODE = /^(?:[^'"#]|'[^']*'|"(?:\\.|[^"\\])*"|(?<=\S)#|['"](?=[^'"]*$))*\s#/;
const BLOCK_START = /\/\*|<!--/;
const WHOLE_LINE_NAMES = new Set(['Dockerfile', '.gitignore', '.dockerignore']);
const SCRIPT_EXTENSIONS = new Set(['.yml', '.yaml', '.sh', '.toml']);
const MARKUP_EXTENSIONS = new Set(['.css', '.html', '.svg']);

function patternsFor(file) {
  if (WHOLE_LINE_NAMES.has(basename(file))) return [HASH_LINE];
  if (SCRIPT_EXTENSIONS.has(extname(file))) return [HASH_LINE, HASH_AFTER_CODE];
  if (MARKUP_EXTENSIONS.has(extname(file))) return [BLOCK_START];
  return [];
}

export function commentLines(file, text) {
  const patterns = patternsFor(file);
  return text.split('\n').flatMap((line, index) => {
    const isShebang = index === 0 && line.startsWith('#!');
    return !isShebang && patterns.some((pattern) => pattern.test(line)) ? [index + 1] : [];
  });
}

function filesUnder(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : filesUnder(path);
    return entry.isFile() && patternsFor(path).length > 0 ? [path] : [];
  });
}

export function commentsInTree(root) {
  return filesUnder(root).flatMap((path) => {
    const file = relative(root, path);
    return commentLines(file, readFileSync(path, 'utf8')).map((line) => ({ file, line }));
  });
}

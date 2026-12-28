const CLASSIFIED_CHARS = 8 * 1024;
const SEPARATORS = new Set([';', '&', '|', '(', ')', '`', '\n']);
const BLANKS = new Set([' ', '\t', '\r']);
const QUOTES = new Set(["'", '"']);

const PACKAGE_TOOLS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const INSTALL_OR_TEST = new Set(['ci', 'install', 'i', 'add', 'test', 't', 'it', 'install-test', 'install-ci-test', 'cit']);
const PACKAGE_VALUE_FLAGS = new Set(['--prefix', '-C', '--dir', '--cwd', '--workspace', '-w', '--filter', '-F']);
const SCRIPT_RUNNERS = new Set(['run', 'run-script']);
const PACKAGE_EXECUTORS = new Set(['exec', 'x', 'dlx']);
const HEAVY_SCRIPT = /test|build|lint|typecheck|check|smoke|e2e/;
const HEAVY_SCRIPT_FILE = /(test|build|lint|smoke|e2e|proof)[^/]*(\/[^/]*)?\.[cm]?[jt]s$/;
const HEAVY_PROGRAMS = new Set(['vitest', 'jest', 'playwright', 'tsc', 'eslint', 'knip', 'pytest', 'gradle', 'gradlew', 'xcodebuild']);
const BUILDERS = new Map<string, ReadonlySet<string>>([
  ['cargo', new Set(['test', 'build'])],
  ['go', new Set(['test', 'build'])],
  ['next', new Set(['build'])],
  ['vite', new Set(['build'])],
  ['docker', new Set(['build', 'buildx'])],
]);
const PREFIXES = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', 'time', 'nice', 'nohup', 'exec', 'command', 'env', 'timeout', 'stdbuf', 'npx', 'bunx']);
const PREFIX_VALUE_FLAGS = new Set(['-p', '--package', '-n', '-k', '-s', '--signal', '--kill-after']);
const RUN_PREFIXES = new Set(['uv', 'poetry', 'pipenv']);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const DURATION = /^\d+(\.\d+)?[smhd]?$/;

interface Scan {
  text: string;
  at: number;
  word: string;
  words: string[];
  segments: string[][];
  heredocs: string[];
  wantsDelimiter: boolean;
}

function endWord(scan: Scan): void {
  if (scan.word === '') return;
  if (scan.wantsDelimiter) scan.heredocs.push(scan.word.replace(/^-/, ''));
  else scan.words.push(scan.word);
  scan.wantsDelimiter = scan.wantsDelimiter && scan.word === '-';
  scan.word = '';
}

function endSegment(scan: Scan): void {
  endWord(scan);
  if (scan.words.length > 0) scan.segments.push(scan.words);
  scan.words = [];
}

function lineEnd(text: string, from: number): number {
  const end = text.indexOf('\n', from);
  return end === -1 ? text.length : end;
}

function skipHeredocs(scan: Scan): void {
  while (scan.heredocs.length > 0 && scan.at < scan.text.length) {
    const end = lineEnd(scan.text, scan.at);
    if (scan.text.slice(scan.at, end).trim() === scan.heredocs[0]) scan.heredocs.shift();
    scan.at = end + 1;
  }
}

function readQuoted(scan: Scan, quote: string): void {
  while (scan.at < scan.text.length && scan.text[scan.at] !== quote) {
    if (quote === '"' && scan.text[scan.at] === '\\') scan.at += 1;
    scan.word += scan.text[scan.at] ?? '';
    scan.at += 1;
  }
  scan.at += 1;
}

function readRedirect(scan: Scan): void {
  endWord(scan);
  if (scan.text[scan.at] !== '<') return;
  if (scan.text[scan.at + 1] === '<') {
    scan.at += 2;
    return;
  }
  scan.at += 1;
  scan.wantsDelimiter = true;
}

function readChar(scan: Scan, char: string): void {
  if (QUOTES.has(char)) readQuoted(scan, char);
  else if (BLANKS.has(char)) endWord(scan);
  else if (char === '<') readRedirect(scan);
  else if (char === '#' && scan.word === '') scan.at = lineEnd(scan.text, scan.at);
  else if (char === '\\') {
    const next = scan.text[scan.at] ?? '';
    scan.word += next === '\n' ? '' : next;
    scan.at += 1;
  } else if (SEPARATORS.has(char)) {
    endSegment(scan);
    if (char === '\n') skipHeredocs(scan);
  } else scan.word += char;
}

function segmentsOf(command: string): string[][] {
  const scan: Scan = { text: command.slice(0, CLASSIFIED_CHARS), at: 0, word: '', words: [], segments: [], heredocs: [], wantsDelimiter: false };
  while (scan.at < scan.text.length) {
    const char = scan.text[scan.at] ?? '';
    scan.at += 1;
    readChar(scan, char);
  }
  endSegment(scan);
  return scan.segments;
}

function programStart(words: readonly string[]): number {
  let at = 0;
  let prefixed = false;
  while (at < words.length) {
    const word = words[at] ?? '';
    if (RUN_PREFIXES.has(word) && words[at + 1] === 'run') at += 2;
    else if (PREFIXES.has(word)) at += 1;
    else if (ASSIGNMENT.test(word)) at += 1;
    else if (prefixed && PREFIX_VALUE_FLAGS.has(word)) at += 2;
    else if (prefixed && (word.startsWith('-') || DURATION.test(word))) at += 1;
    else return at;
    prefixed = true;
  }
  return at;
}

function positionals(args: readonly string[], valueFlags: ReadonlySet<string>): string[] {
  const found: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const word = args[at] ?? '';
    if (valueFlags.has(word)) at += 1;
    else if (!word.startsWith('-') && !word.startsWith('+') && !word.startsWith('>')) found.push(word);
  }
  return found;
}

function isHeavyPackageCommand(args: readonly string[]): boolean {
  const [subcommand = '', target = ''] = positionals(args, PACKAGE_VALUE_FLAGS);
  if (SCRIPT_RUNNERS.has(subcommand)) return HEAVY_SCRIPT.test(target);
  if (PACKAGE_EXECUTORS.has(subcommand)) return HEAVY_PROGRAMS.has(target);
  return INSTALL_OR_TEST.has(subcommand) || HEAVY_PROGRAMS.has(subcommand) || HEAVY_SCRIPT.test(subcommand);
}

function isHeavyProgram(program: string, args: readonly string[]): boolean {
  if (HEAVY_PROGRAMS.has(program)) return true;
  if (PACKAGE_TOOLS.has(program)) return isHeavyPackageCommand(args);
  if (program === 'node' || program === 'tsx') return args.includes('--test') || HEAVY_SCRIPT_FILE.test(positionals(args, PACKAGE_VALUE_FLAGS)[0] ?? '');
  if (program === 'python' || program === 'python3') return args[0] === '-m' && args[1] === 'pytest';
  const targets = positionals(args, PACKAGE_VALUE_FLAGS);
  if (program === 'make') return targets.some((target) => HEAVY_SCRIPT.test(target));
  return BUILDERS.get(program)?.has(targets[0] ?? '') === true;
}

export function isHeavyCommand(command: string): boolean {
  return segmentsOf(command).some((words) => {
    const at = programStart(words);
    const program = words[at]?.split('/').at(-1) ?? '';
    return isHeavyProgram(program, words.slice(at + 1));
  });
}

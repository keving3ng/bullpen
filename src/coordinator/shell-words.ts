const LINE_CONTINUATION = /\\\n/g;
const COMMENT = /(?<=^|[\s;&|()])#[^\n]*/g;
const COMMAND_SEPARATOR = /[;&|\n]/;
const BRACKET = /[()`]/;
const COMMAND_OR_BRACKET = /[;&|\n()`]/;
const SUBSTITUTION = /\$\([^()`]*\)|`[^()`]*`/g;
const WORD_SEPARATOR = /[\s"'()`]+/;
const PLAIN_QUOTED_WORD = /(?<=^|[\s=])(?:'[^'"()`$\\;&|\n]*'|"[^'"()`$\\;&|\n]*")(?=$|[\s;&|])/g;
const PLAIN_TEXT = /^[\w\s./:@%+,=^;&|>~#-]*$/;
const BACKGROUND = /(?<![&>])&(?![&>])/;
const ASSIGNMENT = /^\w+=/;
const NUMBER = /^[+-]?(?:0x[\da-f.]+(?:p[+-]?\d+)?|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|inf(?:inity)?)[smhd]?$/i;
const QUOTED_TEXT = /'[^']*'|"[^"]*"/g;
const QUOTE = /['"]/g;
const SHELL_MARK = /[\s;&|()`#]/g;
const SCRIPT_FILE = /^\.{1,2}\/|\.(?:sh|bash|[cm]?js|ts|py|rb|pl)$/;
const TEST_FILE = /\.(?:test|spec)\.\w+$/;
const KEYWORDS: readonly string[] = ['if', 'then', 'elif', 'else', 'do', 'while', 'until', 'for', 'case', 'select', 'function', 'coproc'];
const SHELLS: readonly string[] = ['bash', 'sh', 'zsh', 'dash'];
const INTERPRETERS: readonly string[] = ['node', 'tsx', 'ts-node', 'deno', 'bun', 'python', 'ruby', 'perl', 'php'];
const VERSIONED_NAME = /^([a-z-]+)[\d.]*$/;
const PROJECT_RUNNERS: readonly string[] = ['uv', 'poetry', 'pipenv', 'bundle'];
const PACKAGE_RUNNERS: readonly string[] = ['npm', 'pnpm', 'yarn', ...PROJECT_RUNNERS];
const WRAPPERS: readonly string[] = ['sudo', 'doas', 'env', 'exec', 'command', 'nohup', 'setsid', 'nice', 'ionice', 'stdbuf', 'time', 'timeout', 'xargs', 'watch', 'npx', 'bunx', 'dlx'];
const OPTIONS_WITH_VALUE: readonly string[] = ['-u', '-g', '-s', '-k', '-I', '-p', '-r', '-D', '--user', '--group', '--signal', '--chdir', '--package', '--import', '--require', '--loader', '--env-file'];
const OPTIONS_WITHOUT_VALUE: readonly string[] = ['-y', '--yes', '-E', '-H', '-n', '--test'];
const DETACHERS: readonly string[] = ['nohup', 'setsid', 'disown', 'tmux', 'screen', 'at', 'batch', 'daemonize', 'pm2', 'systemd-run', 'systemctl', 'launchctl', 'crontab', 'docker', 'podman'];
const TAKES_ANY_WORDS: readonly string[] = [...DETACHERS.filter((name) => !WRAPPERS.includes(name)), 'ssh', 'su', 'runuser', 'chroot', 'flock', 'parallel', 'deno', 'bun'];
const SSH_LOGIN = /^[\w.-]+@[\w.-]+$/;
const RUNS_ITS_TEXT: readonly string[] = ['ssh', 'eval', 'alias'];
const SOURCES_A_FILE: readonly string[] = ['.', 'source'];

export function nameOf(word: string): string {
  return word.slice(word.lastIndexOf('/') + 1);
}

function commandsBetween(separated: readonly string[]): string[][] {
  return separated
    .map((part) => part.split(WORD_SEPARATOR).filter((word) => word !== ''))
    .filter((words) => words.length > 0 && words[0]?.startsWith('#') !== true);
}

function readingsOf(text: string): string[][] {
  if (!BRACKET.test(text)) return [text.split(COMMAND_SEPARATOR)];
  return [text.replace(SUBSTITUTION, ' ').split(COMMAND_SEPARATOR), text.split(COMMAND_SEPARATOR), text.split(COMMAND_OR_BRACKET)];
}

function withQuotedTextAsOneWord(text: string): string {
  return text.replace(QUOTED_TEXT, (quoted) => quoted.replace(QUOTE, '').replace(SHELL_MARK, '_'));
}

export function possibleCommandsIn(command: string): string[][] {
  const joined = [command, command.replace(COMMENT, '')].map((text) => text.replace(LINE_CONTINUATION, ''));
  return [...new Set([command, ...joined, ...joined.map(withQuotedTextAsOneWord)])].flatMap(readingsOf).flatMap(commandsBetween);
}

function isWrapping(word: string): boolean {
  return word.startsWith('-') || word.startsWith('$') || word === '!' || word === '{' || ASSIGNMENT.test(word) || NUMBER.test(word) || [...KEYWORDS, ...WRAPPERS, ...SHELLS].includes(nameOf(word));
}

function isUnknownOption(word: string): boolean {
  return word.startsWith('-') && !word.includes('=') && !OPTIONS_WITH_VALUE.includes(word) && !OPTIONS_WITHOUT_VALUE.includes(word);
}

export function unversionedNameOf(word: string): string {
  return VERSIONED_NAME.exec(nameOf(word))?.[1] ?? '';
}

function isInterpreter(word: string): boolean {
  return INTERPRETERS.includes(unversionedNameOf(word));
}

function startsAnother(word: string, previous: string): boolean {
  return isWrapping(word) || isInterpreter(word) || PACKAGE_RUNNERS.includes(word) || (word === 'run' && PROJECT_RUNNERS.includes(previous));
}

function wordsUpToProgram(words: readonly string[]): readonly string[] {
  const withValue = words.some((word) => nameOf(word) === 'xargs') ? [...OPTIONS_WITH_VALUE, '-E'] : OPTIONS_WITH_VALUE;
  const last = words.findIndex((word, index) => !startsAnother(word, words[index - 1] ?? '') && !withValue.includes(words[index - 1] ?? ''));
  const reached = last === -1 ? words : words.slice(0, last + 1);
  const isKubectlExec = nameOf(reached.at(-1) ?? '') === 'kubectl' && words.includes('exec');
  return isKubectlExec || reached.some((word) => isUnknownOption(word) || TAKES_ANY_WORDS.includes(nameOf(word))) ? words : reached;
}

export function possibleProgramsOf(words: readonly string[]): string[] {
  const usesSsh = words.some((word) => nameOf(word) === 'ssh');
  return wordsUpToProgram(words).filter((word) => !isWrapping(word) && !(usesSsh && SSH_LOGIN.test(word)) && !TEST_FILE.test(word)).map(nameOf);
}

export function runsScript(words: readonly string[]): boolean {
  return wordsUpToProgram(words).some((word) => SCRIPT_FILE.test(word) || isInterpreter(word) || SHELLS.includes(nameOf(word)));
}

export function detachesWork(command: string): boolean {
  return BACKGROUND.test(command) || possibleCommandsIn(command).some((words) => wordsUpToProgram(words).some((word) => DETACHERS.includes(nameOf(word))));
}

function runsUnseenCommand(words: readonly string[]): boolean {
  if (KEYWORDS.includes(words[0] ?? '') || SOURCES_A_FILE.includes(words.find((word) => !isWrapping(word)) ?? '')) return true;
  return words.some((word, index) => RUNS_ITS_TEXT.includes(nameOf(word)) || (SHELLS.includes(nameOf(word)) && words[index + 1]?.startsWith('-') !== false));
}

export function isReadExactly(command: string): boolean {
  if (command.includes('#') && command.includes('\\\n')) return false;
  const unquoted = command.replace(LINE_CONTINUATION, '').replace(PLAIN_QUOTED_WORD, 'quoted');
  return PLAIN_TEXT.test(unquoted) && !possibleCommandsIn(command).some(runsUnseenCommand);
}

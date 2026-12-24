const LINE_CONTINUATION = /\\\n/g;
const COMMAND_SEPARATOR = /[;&|\n]/;
const BRACKET = /[()`]/;
const COMMAND_OR_BRACKET = /[;&|\n()`]/;
const SUBSTITUTION = /\$\([^()`]*\)|`[^()`]*`/g;
const WORD_SEPARATOR = /[\s"'()`]+/;
const PLAIN_QUOTED_WORD = /(?<=^|[\s=])(?:'[^'"()`$\\;&|\n]*'|"[^'"()`$\\;&|\n]*")(?=$|[\s;&|])/g;
const PLAIN_TEXT = /^[\w\s./:@%+,=^;&|>~#-]*$/;
const BACKGROUND = /(?<![&>])&(?![&>])/;
const ASSIGNMENT = /^\w+=/;
const NUMBER = /^\d+[smhd]?$/;
const TEST_FILE = /\.(?:test|spec)\.\w+$/;
const KEYWORDS: readonly string[] = ['if', 'then', 'elif', 'else', 'do', 'while', 'until', 'for', 'case', 'select', 'function', 'coproc'];
const SHELLS: readonly string[] = ['bash', 'sh', 'zsh', 'dash'];
const DETACHERS: readonly string[] = ['nohup', 'setsid', 'disown', 'tmux', 'screen', 'at', 'batch', 'daemonize', 'pm2', 'systemd-run', 'systemctl', 'launchctl', 'crontab', 'docker', 'podman'];
const WRAPPERS: readonly string[] = ['sudo', 'doas', 'su', 'env', 'exec', 'command', 'nohup', 'setsid', 'nice', 'ionice', 'stdbuf', 'time', 'timeout', 'xargs', 'npx', 'bunx'];
const INTERPRETERS: readonly string[] = ['node', 'tsx', 'ts-node', 'deno', 'bun', 'python', 'python3', 'ruby', 'perl', 'php'];
const RUNNERS: readonly string[] = [...WRAPPERS.filter((name) => !['npx', 'bunx'].includes(name)), ...SHELLS, ...DETACHERS, ...INTERPRETERS, 'ssh', 'chroot', 'runuser', 'flock', 'watch', 'parallel'];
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

export function possibleCommandsIn(command: string): string[][] {
  const joined = command.replace(LINE_CONTINUATION, '');
  return [...new Set([joined, command])].flatMap(readingsOf).flatMap(commandsBetween);
}

function isWrapping(word: string): boolean {
  return word.startsWith('-') || word.startsWith('$') || word === '!' || word === '{' || ASSIGNMENT.test(word) || NUMBER.test(word) || [...KEYWORDS, ...WRAPPERS, ...SHELLS].includes(nameOf(word));
}

function programIndexOf(words: readonly string[]): number {
  const index = words.findIndex((word) => !isWrapping(word));
  return index === -1 ? words.length : index;
}

export function possibleProgramsOf(words: readonly string[]): string[] {
  const index = programIndexOf(words);
  const hasRunner = words.slice(0, index + 1).some((word) => RUNNERS.includes(nameOf(word)));
  const possible = hasRunner ? words.filter((word) => !word.includes('@')) : words.slice(index, index + 1);
  return possible.filter((word) => !TEST_FILE.test(word)).map(nameOf);
}

export function detachesWork(command: string): boolean {
  return BACKGROUND.test(command) || possibleCommandsIn(command).some((words) => possibleProgramsOf(words).some((program) => DETACHERS.includes(program)));
}

function runsUnseenCommand(words: readonly string[]): boolean {
  if (KEYWORDS.includes(words[0] ?? '') || SOURCES_A_FILE.includes(words[programIndexOf(words)] ?? '')) return true;
  return words.some((word, index) => RUNS_ITS_TEXT.includes(nameOf(word)) || (SHELLS.includes(nameOf(word)) && words[index + 1]?.startsWith('-') !== false));
}

export function isReadExactly(command: string): boolean {
  const unquoted = command.replace(LINE_CONTINUATION, '').replace(PLAIN_QUOTED_WORD, 'quoted');
  return PLAIN_TEXT.test(unquoted) && !possibleCommandsIn(command).some(runsUnseenCommand);
}

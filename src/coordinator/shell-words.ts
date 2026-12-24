const LINE_CONTINUATION = /\\\n/g;
const COMMAND_SEPARATOR = /[;&|\n]/;
const NESTED_COMMAND = 'NESTED';
const BRACKETS = /[()`]/g;
const BACKTICK = '`';
const WORD_SEPARATOR = /[\s"']+/;
const ASSIGNMENT = /^\w+=/;
const NUMBER = /^\d+[smhd]?$/;
const WRAPPERS: readonly string[] = ['sudo', 'env', 'exec', 'command', 'nohup', 'nice', 'time', 'timeout', 'xargs', 'if', 'then', 'else', 'do', 'while', '!', '{'];
const SSH_OPTIONS_WITH_VALUE = /^-[BbcDEeFIiJLlmOopQRSWw]$/;
const SHELLS: readonly string[] = ['bash', 'sh', 'zsh', 'dash'];

export function nameOf(word: string): string {
  return word.slice(word.lastIndexOf('/') + 1);
}

function withNestedApart(command: string): string[] {
  const finished: string[] = [];
  const open: Array<{ text: string; isBacktick: boolean }> = [{ text: '', isBacktick: false }];
  for (const char of command) {
    const current = open.at(-1);
    if (current === undefined) break;
    const closes = open.length > 1 && (current.isBacktick ? char === BACKTICK : char === ')');
    if (closes) {
      finished.push(current.text);
      open.pop();
    } else if (char === '(' || char === BACKTICK) {
      current.text += char === BACKTICK ? `$${NESTED_COMMAND}` : NESTED_COMMAND;
      open.push({ text: '', isBacktick: char === BACKTICK });
    } else current.text += char === ')' ? ' ' : char;
  }
  const unbalanced = open.length > 1 ? [command.replace(BRACKETS, ' ')] : [];
  return [...finished, ...open.map(({ text }) => text), ...unbalanced];
}

function isWrapping(word: string): boolean {
  return word.startsWith('-') || ASSIGNMENT.test(word) || NUMBER.test(word) || WRAPPERS.includes(word) || SHELLS.includes(nameOf(word));
}

export function programOf(words: readonly string[]): string | undefined {
  return words.find((word) => !isWrapping(word));
}

function remoteCommandOf(words: readonly string[]): string[] {
  if (nameOf(programOf(words) ?? '') !== 'ssh') return [];
  const rest = words.slice(words.findIndex((word) => nameOf(word) === 'ssh') + 1);
  const host = rest.findIndex((word, index) => !word.startsWith('-') && !SSH_OPTIONS_WITH_VALUE.test(rest[index - 1] ?? ''));
  return host === -1 ? [] : rest.slice(host + 1);
}

export function simpleCommandsIn(command: string): string[][] {
  return withNestedApart(command.replace(LINE_CONTINUATION, ' '))
    .flatMap((text) => text.split(COMMAND_SEPARATOR))
    .map((part) => part.split(WORD_SEPARATOR).filter((word) => word !== ''))
    .filter((words) => words[0]?.startsWith('#') !== true)
    .flatMap((words) => [words, remoteCommandOf(words)])
    .filter((words) => words.length > 0);
}

export function runsUnseenCommand(words: readonly string[]): boolean {
  const program = programOf(words);
  if (program === undefined || program.startsWith('<')) return words.some((word) => SHELLS.includes(nameOf(word)));
  return program.startsWith('$') || program === 'eval';
}

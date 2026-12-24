const LINE_CONTINUATION = /\\\n/g;
const COMMAND_SEPARATOR = /[;&|\n()`]/;
const WORD_SEPARATOR = /[\s"']+/;
const ASSIGNMENT = /^\w+=/;
const NUMBER = /^\d+[smhd]?$/;
const WRAPPERS: readonly string[] = ['sudo', 'env', 'exec', 'command', 'nohup', 'nice', 'time', 'timeout', 'xargs', 'if', 'then', 'else', 'do', 'while', '!', '{'];
const SHELLS: readonly string[] = ['bash', 'sh', 'zsh', 'dash'];

export function nameOf(word: string): string {
  return word.slice(word.lastIndexOf('/') + 1);
}

export function simpleCommandsIn(command: string): string[][] {
  return command
    .replace(LINE_CONTINUATION, ' ')
    .split(COMMAND_SEPARATOR)
    .map((part) => part.split(WORD_SEPARATOR).filter((word) => word !== ''))
    .filter((words) => words.length > 0 && words[0]?.startsWith('#') !== true);
}

function isWrapping(word: string): boolean {
  return word.startsWith('-') || ASSIGNMENT.test(word) || NUMBER.test(word) || WRAPPERS.includes(word) || SHELLS.includes(nameOf(word));
}

export function programOf(words: readonly string[]): string | undefined {
  return words.find((word) => !isWrapping(word));
}

export function runsUnseenCommand(words: readonly string[]): boolean {
  const program = programOf(words);
  if (program === undefined || program.startsWith('<')) return words.some((word) => SHELLS.includes(nameOf(word)));
  return program.startsWith('$') || program === 'eval';
}

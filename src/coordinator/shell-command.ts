const LINE_CONTINUATION = /\\\n\s*/g;
const SEPARATOR = /&&|\|\||\$\(|[;|\n`()]|(?<![&>])&(?![&>])/;
const BACKGROUND = /(?<![&>])&(?![&>])/;
const QUOTE_OR_SPACE = /["'\s]/;
const MAX_LINE_CHARS = 10_000;
const MAX_COMMAND_CHARS = 100_000;
const WRAPPERS: readonly RegExp[] = [
  /^(?:\s+|["']+(?=\s|$)|#.*$|[{}!](?=\s|$))/,
  /^(?:if|then|else|elif|fi|while|until|do|done|time|nohup|command|exec)(?:\s+|$)/,
  /^\w+=(?:"[^"]*"|'[^']*'|[^\s"'])*(?:\s+|["']?$)/,
  /^sudo(?:\s+-[ugh]\s+\S+|\s+-(?![ugh]\s)\S+)*\s+/,
  /^env(?:\s+-\S+)*\s+/,
  /^nice(?:\s+-n\s+\S+|\s+-(?!n\s)\S+)*\s+/,
  /^timeout(?:\s+-[ks]\s+\S+|\s+-(?![ks]\s)\S+)*\s+\S+\s+/,
  /^(?:\S*\/)?(?:ba|z|da)?sh(?:\s+-\w+)*\s+-\w*c\s+["']?/,
];

function joinedLines(command: string): string {
  return command.replace(LINE_CONTINUATION, ' ');
}

export function isTooLongToRead(command: string): boolean {
  return command.length > MAX_COMMAND_CHARS || joinedLines(command).split('\n').some((line) => line.length > MAX_LINE_CHARS);
}

function withoutTrailingQuotes(text: string): string {
  let end = text.length;
  while (end > 0 && QUOTE_OR_SPACE.test(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

function hasOpenQuote(part: string): boolean {
  return part.split('"').length % 2 === 0 || part.split("'").length % 2 === 0;
}

function unwrapped(part: string): string {
  let current = part.trim();
  for (;;) {
    const before = current;
    for (const wrapper of WRAPPERS) current = current.replace(wrapper, '');
    if (current === before) return withoutTrailingQuotes(current);
  }
}

export function simpleCommandsOf(command: string): string[] {
  const line = joinedLines(command);
  const split = line.split(SEPARATOR);
  return (split.some(hasOpenQuote) ? [line, ...split] : split).map(unwrapped).filter((part) => part !== '');
}

export function runsInBackground(command: string): boolean {
  return BACKGROUND.test(command);
}

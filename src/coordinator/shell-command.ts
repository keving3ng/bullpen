const LINE_CONTINUATION = /\\\n\s*/g;
const SEPARATOR = /&&|\|\||\$\(|[;|\n`()]|(?<![&>])&(?![&>])/;
const BACKGROUND = /(?<![&>])&(?![&>])/;
const TRAILING_QUOTES = /["'\s]+$/;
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

function hasOpenQuote(part: string): boolean {
  return part.split('"').length % 2 === 0 || part.split("'").length % 2 === 0;
}

function unwrapped(part: string): string {
  let current = part.trim();
  for (;;) {
    const before = current;
    for (const wrapper of WRAPPERS) current = current.replace(wrapper, '');
    if (current === before) return current.replace(TRAILING_QUOTES, '');
  }
}

export function simpleCommandsOf(command: string): string[] {
  const line = command.replace(LINE_CONTINUATION, ' ');
  const split = line.split(SEPARATOR);
  return (split.some(hasOpenQuote) ? [line, ...split] : split).map(unwrapped).filter((part) => part !== '');
}

export function runsInBackground(command: string): boolean {
  return BACKGROUND.test(command);
}

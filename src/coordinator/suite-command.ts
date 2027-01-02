type Operator = ';' | '&&' | '||' | '|';

interface ShellStep {
  before: Operator;
  words: string[];
  writes: string[];
}

export interface SuiteCommand {
  full: boolean;
  zeroMeansPass: boolean;
  othersMayFail: boolean;
  othersTakeTime: boolean;
  printsExit: boolean;
  logs: string[];
}

const BLANK = /(?:[ \t\r]|\\\n)*(?:(?<=^|[\s;&|])#[^\n]*)?/y;
const OPERATOR = /&&|\|\||\|&?|;|\n/y;
const REDIRECT = /(?:\d|&)?>{1,2}(?:&[\d-])?/y;
const WORD = /(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|\$\((?:[^()'"]|'[^']*'|"[^"]*"|\([^()]*\))*\)|[^\s'"\\;&|<>()`])+/y;
const WORD_PART = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g;

const ASSIGNMENT = /^(\w+)=([\s\S]*)$/;
const RUNNER_ENV: readonly string[] = ['CI', 'NODE_ENV', 'FORCE_COLOR', 'NO_COLOR', 'TERM', 'TMPDIR', 'TZ', 'LANG', 'LC_ALL', 'BULLPEN_REQUIRE_BASELINE_COMPARE'];
const NODE_LIMITS = /^(?:\s*--(?:max-old-space-size=\d+|disable-warning=\w+|no-warnings))+\s*$/;
const READ_BY_RUNNERS = /^(?:node_|npm_|path$)/i;
const WRAPPERS: readonly string[] = ['time', 'command', 'env', 'nohup', 'nice', 'ionice', 'stdbuf', 'timeout'];
const WRAPPER_OPTION = /^-|^\d+(?:\.\d+)?[smhd]?$/;
const QUIET_OPTIONS: readonly string[] = ['--silent', '-s'];
const PACKAGE_TOOLS: readonly string[] = ['npm', 'pnpm', 'yarn'];
const SET_OPTION = /^[-+][eux]*o?$|^(?:pipefail|errexit|nounset|xtrace)$/;
const SHOWS_TEXT: readonly string[] = ['echo', 'printf'];
const LOG_READERS: readonly string[] = ['cat', 'grep', 'head', 'rg', 'tail', 'wc'];
const QUICK: readonly string[] = [...SHOWS_TEXT, ...LOG_READERS, 'awk', 'cd', 'cut', 'date', 'ls', 'mkdir', 'pwd', 'rm', 'sed', 'sort', 'tee', 'tr', 'true', 'ulimit', 'umask', 'uniq'];
const MAY_FIND_NOTHING: readonly string[] = ['grep', 'rg'];
const GIT_KEEPS_TREE: readonly string[] = ['add', 'commit', 'diff', 'log', 'rev-parse', 'show', 'status'];
const PACKAGE_WORK: readonly string[] = ['ci', 'install', 'run'];
const NONZERO = /^[1-9]\d*$/;
const MAY_WRITE = />|\b(?:tee|cp|mv|rm|dd|truncate|sed -i)\b/;

const NOT_FULL: SuiteCommand = { full: false, zeroMeansPass: false, othersMayFail: false, othersTakeTime: false, printsExit: true, logs: [] };

class ShellReader {
  private at = 0;

  constructor(private readonly text: string) {}

  steps(): ShellStep[] | undefined {
    const steps: ShellStep[] = [];
    let step: ShellStep = { before: ';', words: [], writes: [] };
    while (this.take(BLANK) !== undefined && this.at < this.text.length) {
      const operator = this.take(OPERATOR);
      if (operator === undefined && !this.readPart(step)) return undefined;
      if (operator === undefined || step.words.length === 0) continue;
      steps.push(step);
      step = { before: operatorOf(operator), words: [], writes: [] };
    }
    return step.words.length === 0 ? steps : [...steps, step];
  }

  private readPart(step: ShellStep): boolean {
    const redirect = this.take(REDIRECT);
    if (redirect !== undefined && /&[\d-]$/.test(redirect)) return true;
    if (redirect !== undefined) this.take(BLANK);
    const word = this.take(WORD);
    if (word === undefined) return false;
    (redirect === undefined ? step.words : step.writes).push(unquoted(word));
    return true;
  }

  private take(pattern: RegExp): string | undefined {
    pattern.lastIndex = this.at;
    const found = pattern.exec(this.text)?.[0];
    this.at += found?.length ?? 0;
    return found;
  }
}

function operatorOf(text: string): Operator {
  if (text === '&&' || text === '||') return text;
  return text.startsWith('|') ? '|' : ';';
}

function unquoted(word: string): string {
  return word.replace(WORD_PART, (_, single?: string, double?: string, escaped?: string) => single?.replaceAll('$', '') ?? double ?? escaped ?? '');
}

function isRunnerEnv(word: string): boolean {
  const [, name = '', value = ''] = ASSIGNMENT.exec(word) ?? [];
  return RUNNER_ENV.includes(name) || (name === 'NODE_OPTIONS' && NODE_LIMITS.test(value));
}

function withoutWrappers(words: readonly string[]): readonly string[] {
  const [first = ''] = words;
  if (ASSIGNMENT.test(first)) return isRunnerEnv(first) ? withoutWrappers(words.slice(1)) : [];
  if (!WRAPPERS.includes(first)) return words;
  const next = words.findIndex((word, index) => index > 0 && !WRAPPER_OPTION.test(word));
  return next === -1 ? [] : withoutWrappers(words.slice(next));
}

function plainSuite(words: readonly string[]): string {
  const [tool = '', ...rest] = words;
  if (!PACKAGE_TOOLS.includes(tool)) return words.join(' ');
  const args = rest.filter((word) => !QUIET_OPTIONS.includes(word));
  const isTest = args.join(' ') === 'run test' || (tool === 'npm' && args.join(' ') === 't');
  return [tool, ...(isTest ? ['test'] : args)].join(' ');
}

function isLoneAssignment({ words }: ShellStep): boolean {
  return words.every((word) => ASSIGNMENT.test(word) && !READ_BY_RUNNERS.test(ASSIGNMENT.exec(word)?.[1] ?? ''));
}

function isQuick(step: ShellStep): boolean {
  const [program = '', ...args] = step.words;
  if (program === 'export') return args.every(isRunnerEnv);
  if (program === 'set') return args.every((arg) => SET_OPTION.test(arg));
  return QUICK.includes(program) || isLoneAssignment(step);
}

function isWork({ words }: ShellStep): boolean {
  const [program = '', subcommand = ''] = words;
  if (program === 'git') return GIT_KEEPS_TREE.includes(subcommand);
  return program === 'sleep' || (PACKAGE_TOOLS.includes(program) && PACKAGE_WORK.includes(subcommand));
}

function isGuard({ before, words }: ShellStep): boolean {
  return before === '||' && words[0] === 'exit' && NONZERO.test(words[1] ?? '');
}

function isSetOn(steps: readonly ShellStep[], name: string, letter?: string): boolean {
  const options = steps.filter((step) => step.words[0] === 'set').flatMap(({ words }) => words);
  const switches = options.flatMap((word, index) => {
    if (word === name) return [options[index - 1] ?? ''];
    return letter !== undefined && /^[-+]/.test(word) && word.includes(letter) ? [word] : [];
  });
  return switches.at(-1)?.startsWith('-') === true;
}

function namesAny(words: readonly string[], refs: ReadonlySet<string>): boolean {
  return words.some((word) => [...refs].some((ref) => word.includes(ref)));
}

function keepExit(kept: Set<string>, refs: ReadonlySet<string>, { before, words }: ShellStep): void {
  const [, name, value = ''] = ASSIGNMENT.exec(words[0] ?? '') ?? [];
  if (name === undefined) return;
  const change = refs.has(value) && before !== '&&' ? 'add' : 'delete';
  for (const ref of [`$${name}`, `\${${name}}`]) kept[change](ref);
}

function readExit(before: readonly ShellStep[], suite: ShellStep, after: readonly ShellStep[]): Pick<SuiteCommand, 'zeroMeansPass' | 'printsExit'> {
  const pipeEnd = after.findIndex((step) => step.before !== '|');
  const rest = pipeEnd === -1 ? [] : after.slice(pipeEnd);
  const isPiped = after[0]?.before === '|';
  const stopsOnFailure = isSetOn(before, 'errexit', 'e') && suite.before === ';';
  let sure = !isPiped || isSetOn(before, 'pipefail');
  if (sure && stopsOnFailure && (rest[0]?.before ?? ';') === ';') return { zeroMeansPass: true, printsExit: false };
  const kept = new Set<string>();
  let printsExit = false;
  for (const [index, step] of rest.entries()) {
    const [program = '', ...args] = step.words;
    const fresh = index === 0 ? [...(sure ? ['$?'] : []), ...(isPiped ? ['${PIPESTATUS[0]}'] : [])] : [];
    const refs = new Set([...kept, ...fresh]);
    if (program === 'exit' && isGuard(step) && sure) return { zeroMeansPass: true, printsExit };
    if (program === 'exit') return { zeroMeansPass: refs.has(args[0] ?? '') && step.before === ';' && index === rest.length - 1, printsExit };
    if (SHOWS_TEXT.includes(program)) printsExit ||= namesAny(args, refs);
    keepExit(kept, refs, step);
    if (step.before === ';' || step.before === '||') sure = false;
  }
  return { zeroMeansPass: sure, printsExit };
}

function logsOf(steps: readonly ShellStep[]): string[] {
  const named = steps.flatMap(({ words, writes }) => [...writes, ...(words[0] === 'tee' ? words.slice(1).filter((word) => !word.startsWith('-')) : [])]);
  return [...new Set(named)].filter((path) => !path.includes('$') && path !== '/dev/null');
}

export function readSuiteCommand(command: string, testCommand: string): SuiteCommand {
  const whole = { full: true, zeroMeansPass: true, othersMayFail: false, othersTakeTime: false, printsExit: false, logs: [] };
  if (command.trim() === testCommand) return whole;
  const wanted = plainSuite(testCommand.split(' '));
  const steps = new ShellReader(command).steps() ?? [];
  const isSuite = (step: ShellStep): boolean => plainSuite(withoutWrappers(step.words)) === wanted;
  const at = steps.findIndex(isSuite);
  const suite = steps[at];
  if (suite === undefined || suite.before === '|' || suite.before === '||') return NOT_FULL;
  const before = steps.slice(0, at);
  const after = steps.slice(at + 1);
  const others = [...before, ...after];
  const isKnown = (step: ShellStep): boolean => !isSuite(step) && (isQuick(step) || isWork(step));
  if (!before.every((step) => isKnown(step) || isGuard(step)) || !after.every((step) => isKnown(step) || step.words[0] === 'exit')) return NOT_FULL;
  return {
    ...whole, ...readExit(before, suite, after), logs: logsOf([suite, ...after]),
    othersMayFail: others.some((step) => isWork(step) || MAY_FIND_NOTHING.includes(step.words[0] ?? '')),
    othersTakeTime: others.some(isWork),
  };
}

export function readsOnly(command: string, log: string): boolean {
  const steps = new ShellReader(command).steps() ?? [];
  const isRead = ({ before, words, writes }: ShellStep): boolean => {
    if (writes.some((path) => path !== '/dev/null')) return false;
    if (words[0] === 'sleep') return before !== '|';
    if (!LOG_READERS.includes(words[0] ?? '')) return false;
    return before === '|' ? words.every((word) => !word.includes('/')) : words.at(-1) === log && words.slice(0, -1).every((word) => !word.includes('/'));
  };
  return steps.some((step) => step.words.at(-1) === log) && steps.every(isRead);
}

export function mayOverwrite(command: string, log: string): boolean {
  return command.includes(log) && MAY_WRITE.test(command) && !readsOnly(command, log);
}

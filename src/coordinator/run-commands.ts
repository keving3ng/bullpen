import { join } from 'node:path';
import { isRecord } from '../errors.js';
import { realFsOps } from '../fs-ops.js';
import { detachesWork, isReadExactly, nameOf, possibleCommandsIn, possibleProgramsOf, runsScript, unversionedNameOf } from './shell-words.js';
import type { StartedCommand } from './stream.js';

const SAFE_READ = /^(?:cat|head|tail|wc|ls|pwd|grep|rg)(?: (?!-)[\w./@-]+)*$/;
const SAFE_GIT_READ = /^git (?:status|log|diff|show)(?: (?!-)[\w./@~^-]+)*$/;
const REPO_CHECKS: ReadonlyMap<string, string> = new Map([['npm test', 'test'], ['npm run test', 'test'], ['npm run lint', 'lint'], ['npm run build', 'build']]);
const CHECK_TOOL = /^(?:tsc(?: --noEmit)?(?: -p [\w./-]+)?|eslint(?: \.| src)?|vitest run|jest|mocha|knip|vite build|next build|node --test)$/;
const NAME = /^(?:--?[\w:-]+=)?[\w:-]+$/;
const MERGES = /(?:^|\/)merges?(?:$|\?)|mergePullRequest|enablePullRequestAutoMerge/i;

const PACKAGE_TOOLS: readonly string[] = ['npm', 'pnpm', 'yarn', 'bun'];
const PACKAGE_SUBCOMMANDS: readonly string[] = ['ci', 'install', 'i', 'add', 'remove', 'uninstall', 'update', 'ls', 'view', 'audit', 'outdated', 'exec'];
const INSTALLERS: readonly string[] = [...PACKAGE_TOOLS, 'pip', 'pip3', 'uv', 'poetry', 'pipenv', 'apt', 'apt-get', 'apk', 'brew'];
const INSTALLS: readonly string[] = ['install', 'i', 'add', 'remove', 'uninstall'];
const PASSED_ON = /(?<!\|)\|(?!\|)|>(?!&\d)/;
const DEPLOY_TOOLS: readonly string[] = [...PACKAGE_TOOLS, 'npx', 'make', 'just', 'wrangler', 'keg', 'manta', 'kegrun', 'vercel', 'netlify', 'fly', 'flyctl'];
const MIGRATION_TOOLS: readonly string[] = [...PACKAGE_TOOLS, 'npx', 'make', 'just', 'wrangler', 'node', 'python', 'php', 'rails', 'rake'];
const DATABASE_TOOLS: readonly string[] = ['alembic', 'psql', 'mysql', 'mariadb', 'sqlite3', 'pg_restore', 'dbmate', 'flyway', 'drizzle-kit', 'prisma'];
const GIT_OPTIONS_WITH_VALUE: readonly string[] = ['-C', '-c', '--git-dir', '--work-tree', '--namespace'];
const GIT_WITHOUT_PUSH: readonly string[] = ['commit', 'stash', 'log', 'show', 'grep'];
const DEPLOY_VERBS: ReadonlyArray<[tools: readonly string[], ...words: Array<readonly string[]>]> = [
  [['kubectl'], ['apply', 'create', 'delete', 'patch', 'replace', 'rollout', 'scale', 'set']],
  [['helm'], ['install', 'rollback', 'uninstall', 'upgrade']],
  [['terraform', 'tofu', 'pulumi'], ['apply', 'destroy', 'up']],
  [['docker', 'podman', 'docker-compose'], ['down', 'push', 'restart', 'run', 'start', 'stop', 'up']],
  [['gh'], ['release']],
  [['gh'], ['workflow'], ['run']],
];
const DEPLOY_NAMES: readonly string[] = ['deploy', 'publish', 'rollback', 'release'];
const PRINTS_ITS_WORDS: readonly string[] = ['echo', 'printf', 'grep', 'rg', 'cat', 'ls'];
const DIRECTORY_CHANGES: readonly string[] = ['cd', 'pushd', 'popd', 'EnterWorktree', 'ExitWorktree'];
const MAX_COMMAND_CHARS = 50_000;
const MAX_PACKAGE_FILE_BYTES = 200_000;

export interface UnsureCommand {
  text: string;
  tooLong: boolean;
}

export interface CommandRules {
  deployCommand: readonly string[] | undefined;
  pushesToMain: boolean;
  checkoutDir: string | undefined;
}

interface RunningCommand extends UnsureCommand {
  finishesFirst: string | undefined;
  isKnownSafe: boolean;
}

interface Step {
  finishesFirst: string | undefined;
  outlivesCommand: boolean;
}

type Scripts = Readonly<Record<string, unknown>>;

const DEPLOY: Step = { finishesFirst: 'it has started a deploy', outlivesCommand: true };
const MERGE: Step = { finishesFirst: 'its pull request is set to merge', outlivesCommand: true };
const DATABASE: Step = { finishesFirst: 'it has started a database change', outlivesCommand: true };
const UNSEEN: Step = { finishesFirst: undefined, outlivesCommand: true };

function scriptsIn(checkoutDir: string): Scripts {
  try {
    const text = realFsOps.readFile(join(checkoutDir, 'package.json'), MAX_PACKAGE_FILE_BYTES);
    if (Buffer.byteLength(text) >= MAX_PACKAGE_FILE_BYTES) return {};
    const manifest: unknown = JSON.parse(text);
    return isRecord(manifest) && isRecord(manifest['scripts']) ? manifest['scripts'] : {};
  } catch {
    return {};
  }
}

function commandsOfScript(name: string, scripts: Scripts): string[] | undefined {
  if (!Object.hasOwn(scripts, name)) return undefined;
  const commands = [`pre${name}`, name, `post${name}`].filter((script) => Object.hasOwn(scripts, script)).map((script) => scripts[script]);
  return commands.every((command) => typeof command === 'string') ? commands : undefined;
}

function isKnownCheck(script: string): boolean {
  return script.split(' && ').every((command) => CHECK_TOOL.test(command));
}

export function isPlainRead(command: string): boolean {
  return SAFE_READ.test(command) || SAFE_GIT_READ.test(command);
}

const QUOTED_HEREDOC_MESSAGE = /"\$\(cat <<'(\w+)'\n(?:(?!\1\n)[^\n]*\n)*\1\n[ \t]*\)"/g;
const LITERAL_QUOTED = /'[^']*'|"[^"$`]*"/g;
const DISCARDED_OUTPUT = / (?:2>&1|2?> ?\/dev\/null)(?=$|[\s;&|])/g;
const NOT_LITERAL = /['"#<>]/;
const GIT_COMMITTING: readonly string[] = ['commit', 'push'];
const GIT_KEEPING: readonly string[] = ['add', 'status', 'log', 'diff', 'show', 'rev-parse', 'fetch', ...GIT_COMMITTING];
const GIT_RUNS_OR_WRITES = /^(?:--output|--ext-diff|--upload-pack|--receive-pack|--exec)/;
const KEEPING_PROGRAMS: readonly string[] = ['cat', 'head', 'tail', 'wc', 'ls', 'pwd', 'grep', 'echo', 'cd'];
const SEGMENT_SEPARATOR = /[;&|\n]+/;

export interface ShellEffect {
  commits: boolean;
  changes: boolean;
}

function literalFormOf(command: string): string | undefined {
  const messageless = command.replace(QUOTED_HEREDOC_MESSAGE, 'quoted');
  if (messageless.includes('\\')) return undefined;
  const bare = messageless.replace(LITERAL_QUOTED, 'quoted').replace(DISCARDED_OUTPUT, ' ');
  return NOT_LITERAL.test(bare) || !isReadExactly(bare) ? undefined : bare;
}

function gitWords([program, ...rest]: readonly string[]): readonly string[] | undefined {
  if (program !== 'git') return undefined;
  return rest[0] === '-C' ? rest.slice(2) : rest;
}

function keepsTree(words: readonly string[]): boolean {
  const git = gitWords(words);
  if (git === undefined) return KEEPING_PROGRAMS.includes(words[0] ?? '');
  return GIT_KEEPING.includes(git[0] ?? '') && !git.some((word) => GIT_RUNS_OR_WRITES.test(word));
}

export function shellEffectOf(command: string): ShellEffect {
  const bare = literalFormOf(command);
  if (bare === undefined) return { commits: false, changes: true };
  const segments = bare.split(SEGMENT_SEPARATOR).map((segment) => segment.trim()).filter((segment) => segment !== '').map((segment) => segment.split(/\s+/));
  const firstChange = segments.findIndex((words) => !keepsTree(words));
  const untouched = firstChange === -1 ? segments : segments.slice(0, firstChange);
  const commits = untouched.some((words) => GIT_COMMITTING.includes(gitWords(words)?.[0] ?? ''));
  return { commits, changes: firstChange !== -1 };
}

function isSafeCommand(command: string, scripts: Scripts): boolean {
  if (isPlainRead(command)) return true;
  const check = REPO_CHECKS.get(command);
  return check !== undefined && commandsOfScript(check, scripts)?.every(isKnownCheck) === true;
}

function isNamedLike(word: string, parts: readonly string[]): boolean {
  return NAME.test(word) && parts.some((part) => word.toLowerCase().includes(part));
}

function hasTool(words: readonly string[], tools: readonly string[]): boolean {
  return words.some((word) => tools.includes(nameOf(word)) || tools.includes(unversionedNameOf(word)));
}

function hasProgramLike(words: readonly string[], part: string): boolean {
  return possibleProgramsOf(words).some((program) => program.toLowerCase().includes(part));
}

function gitSubcommandOf(words: readonly string[]): string | undefined {
  const git = words.findIndex((word) => nameOf(word) === 'git');
  return words.find((word, index) => index > git && !word.startsWith('-') && !GIT_OPTIONS_WITH_VALUE.includes(words[index - 1] ?? ''));
}

function isGitPush(words: readonly string[]): boolean {
  return hasTool(words, ['git']) && words.includes('push') && !GIT_WITHOUT_PUSH.includes(gitSubcommandOf(words) ?? '');
}

function runsNoneOfItsWords(words: readonly string[]): boolean {
  const [program, ...others] = possibleProgramsOf(words);
  if (program === undefined || others.length > 0) return false;
  return PRINTS_ITS_WORDS.includes(program) || (program === 'git' && GIT_WITHOUT_PUSH.includes(gitSubcommandOf(words) ?? ''));
}

function isDeploy(words: readonly string[]): boolean {
  if (hasProgramLike(words, 'deploy') || (runsScript(words) && DEPLOY_NAMES.some((name) => hasProgramLike(words, name)))) return true;
  if ((hasTool(words, DEPLOY_TOOLS) || runsScript(words)) && words.some((word) => isNamedLike(word, DEPLOY_NAMES))) return true;
  return DEPLOY_VERBS.some(([tools, ...groups]) => hasTool(words, tools) && groups.every((group) => words.some((word) => group.includes(word))));
}

function isPackageInstall(words: readonly string[]): boolean {
  const [tool, subcommand] = possibleProgramsOf(words);
  const after = words.findIndex((word) => nameOf(word) === tool) + 1;
  return INSTALLERS.includes(tool ?? '') && INSTALLS.includes(subcommand ?? words[after] ?? '');
}

function isDatabaseChange(words: readonly string[]): boolean {
  if (isPackageInstall(words)) return false;
  if (hasProgramLike(words, 'migrat') || hasTool(words, DATABASE_TOOLS) || (words.includes('d1') && words.includes('execute'))) return true;
  return (hasTool(words, MIGRATION_TOOLS) || runsScript(words)) && words.some((word) => isNamedLike(word, ['migrat']));
}

function scriptNamesIn(words: readonly string[]): Array<string | undefined> {
  return words.flatMap((word, index) => {
    if (!PACKAGE_TOOLS.includes(nameOf(word))) return [];
    const next = words[index + 1];
    if (next === undefined || PACKAGE_SUBCOMMANDS.includes(next)) return [];
    return [next === 'run' ? words[index + 2] : next];
  });
}

function isConfiguredDeploy(command: string, { deployCommand }: CommandRules): boolean {
  const configured = deployCommand?.join(' ') ?? '';
  return configured !== '' && command.includes(configured);
}

class StepReader {
  private readonly scriptsRead = new Set<string>();

  constructor(private readonly rules: CommandRules, private readonly scripts: Scripts) {}

  stepsOf(command: string): Step[] {
    const detaches = detachesWork(command);
    const isExact = isReadExactly(command);
    const mayRunPrintedWords = !isExact || detaches || PASSED_ON.test(command);
    const steps = [
      ...(isConfiguredDeploy(command, this.rules) ? [DEPLOY] : []),
      ...(isExact && !detaches ? [] : [UNSEEN]),
      ...possibleCommandsIn(command).filter((words) => mayRunPrintedWords || !runsNoneOfItsWords(words)).flatMap((words) => this.stepsOfWords(words)),
    ];
    return detaches ? steps.map((step) => ({ ...step, outlivesCommand: true })) : steps;
  }

  private stepsOfWords(words: readonly string[]): Step[] {
    const steps: Step[] = [];
    if (isDeploy(words)) steps.push(DEPLOY);
    if (hasTool(words, ['gh', 'curl']) && words.some((word) => MERGES.test(word))) steps.push(MERGE);
    if (isGitPush(words)) steps.push({ finishesFirst: 'it is pushing its work', outlivesCommand: this.rules.pushesToMain });
    if (isDatabaseChange(words)) steps.push(DATABASE);
    return [...steps, ...[...new Set(scriptNamesIn(words))].flatMap((name) => this.stepsOfScript(name))];
  }

  private stepsOfScript(name: string | undefined): Step[] {
    if (name !== undefined && this.scriptsRead.has(name)) return [];
    const commands = name === undefined ? undefined : commandsOfScript(name, this.scripts);
    if (name === undefined || commands === undefined) return [UNSEEN];
    this.scriptsRead.add(name);
    return commands.flatMap((command) => this.stepsOf(command));
  }
}

function finishesFirstOf(steps: readonly Step[]): string | undefined {
  return steps.find((step) => step.finishesFirst !== undefined)?.finishesFirst;
}

export class RunCommands {
  private readonly open = new Map<string, RunningCommand>();
  private readonly lasting: RunningCommand[] = [];
  private changedDirectory = false;

  started({ id, command, background }: StartedCommand, rules: CommandRules): void {
    const text = command.trim();
    if (text.length > MAX_COMMAND_CHARS) {
      this.changedDirectory = true;
      this.lasting.push({ text, tooLong: true, isKnownSafe: false, finishesFirst: undefined });
      return;
    }
    this.changedDirectory ||= possibleCommandsIn(text).some((words) => words.some((word) => DIRECTORY_CHANGES.includes(word)));
    const scripts = this.changedDirectory || rules.checkoutDir === undefined ? {} : scriptsIn(rules.checkoutDir);
    const inBackground = background || id === undefined;
    const isKnownSafe = !inBackground && !isConfiguredDeploy(text, rules) && isSafeCommand(text, scripts);
    const steps = isKnownSafe ? [] : new StepReader(rules, scripts).stepsOf(text);
    const running = { text, tooLong: false, isKnownSafe, finishesFirst: finishesFirstOf(steps) };
    if (id !== undefined) this.open.set(id, running);
    const outliving = inBackground ? steps : steps.filter((step) => step.outlivesCommand);
    if (inBackground || outliving.length > 0) this.lasting.push({ ...running, finishesFirst: finishesFirstOf(outliving) });
  }

  ended(toolId: string, movedToBackground: boolean): void {
    const running = this.open.get(toolId);
    this.open.delete(toolId);
    if (running !== undefined && movedToBackground) this.lasting.push({ ...running, isKnownSafe: false });
  }

  attemptEnded(): void {
    this.open.clear();
    this.changedDirectory = false;
  }

  finishesFirst(): string | undefined {
    return this.running().find((command) => command.finishesFirst !== undefined)?.finishesFirst;
  }

  notKnownSafe(): UnsureCommand[] {
    const unsure = this.running().filter((command) => !command.isKnownSafe);
    return [...new Map(unsure.map(({ text, tooLong }) => [text, { text, tooLong }])).values()];
  }

  private running(): RunningCommand[] {
    return [...this.lasting, ...this.open.values()];
  }
}

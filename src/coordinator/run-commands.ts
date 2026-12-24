import { join } from 'node:path';
import { isRecord } from '../errors.js';
import { realFsOps } from '../fs-ops.js';
import { isReadExactly, nameOf, possibleCommandsIn, programOf } from './shell-words.js';
import type { StartedCommand } from './stream.js';

const SAFE_READ = /^(?:cat|head|tail|wc|ls|pwd|grep|rg)(?: (?!-)[\w./@-]+)*$/;
const SAFE_GIT_READ = /^git (?:status|log|diff|show)(?: (?!-)[\w./@~^-]+)*$/;
const REPO_CHECKS: ReadonlyMap<string, string> = new Map([['npm test', 'test'], ['npm run test', 'test'], ['npm run lint', 'lint'], ['npm run build', 'build']]);
const PLAIN_SCRIPT = /^[\w./:@=, &-]+$/;
const CHECK_TOOL = /^(?:(?:tsc|eslint|vitest|jest|mocha|knip|stylelint|vite build|next build)(?: |$)|node --test(?: --test-[\w=-]+| [\w./][\w./-]*)*$)/;
const NAME = /^[\w:-]+$/;
const BACKGROUND = /(?<![&>])&(?![&>])/;

const PACKAGE_TOOLS: readonly string[] = ['npm', 'pnpm', 'yarn', 'bun'];
const PACKAGE_SUBCOMMANDS: readonly string[] = ['ci', 'install', 'i', 'add', 'remove', 'uninstall', 'update', 'ls', 'view', 'audit', 'outdated', 'exec'];
const DEPLOY_TOOLS: readonly string[] = [...PACKAGE_TOOLS, 'npx', 'wrangler', 'keg', 'manta', 'kegrun', 'vercel', 'netlify', 'flyctl'];
const MIGRATION_TOOLS: readonly string[] = [...PACKAGE_TOOLS, 'npx', 'node', 'python', 'python3', 'php', 'rails', 'rake'];
const DATABASE_TOOLS: readonly string[] = ['alembic', 'psql', 'mysql', 'mariadb', 'sqlite3', 'pg_restore', 'dbmate', 'flyway', 'drizzle-kit', 'prisma'];
const GIT_SUBCOMMANDS: readonly string[] = ['push', 'commit', 'stash', 'log', 'show', 'grep'];
const DEPLOY_VERBS: ReadonlyArray<[tools: readonly string[], ...words: Array<readonly string[]>]> = [
  [['kubectl'], ['apply', 'create', 'delete', 'patch', 'replace', 'rollout', 'scale', 'set']],
  [['helm'], ['install', 'rollback', 'uninstall', 'upgrade']],
  [['terraform', 'tofu', 'pulumi'], ['apply', 'destroy', 'up']],
  [['docker', 'podman', 'docker-compose'], ['down', 'push', 'restart', 'run', 'start', 'stop', 'up']],
  [['gh'], ['release']],
  [['gh'], ['workflow'], ['run']],
];
const DEPLOY_NAMES: readonly string[] = ['deploy', 'publish', 'rollback'];
const DIRECTORY_CHANGES: readonly string[] = ['cd', 'pushd', 'popd'];
const MAX_COMMAND_CHARS = 50_000;
const MAX_PACKAGE_FILE_BYTES = 200_000;

export interface UnsureCommand {
  text: string;
  tooLong: boolean;
}

export interface CommandRules {
  deployCommand: readonly string[] | undefined;
  pushesToMain: boolean;
  checkoutDir: string;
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
const DATABASE: Step = { finishesFirst: 'it is changing a database', outlivesCommand: false };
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
  return PLAIN_SCRIPT.test(script) && script.split(' && ').every((command) => CHECK_TOOL.test(command) && !command.includes('&'));
}

function isSafeCommand(command: string, scripts: Scripts): boolean {
  if (SAFE_READ.test(command) || SAFE_GIT_READ.test(command)) return true;
  const check = REPO_CHECKS.get(command);
  return check !== undefined && commandsOfScript(check, scripts)?.every(isKnownCheck) === true;
}

function isNamedLike(word: string, parts: readonly string[]): boolean {
  return NAME.test(word) && parts.some((part) => word.toLowerCase().includes(part));
}

function hasTool(words: readonly string[], tools: readonly string[]): boolean {
  return words.some((word) => tools.includes(nameOf(word)));
}

function isDeploy(words: readonly string[]): boolean {
  const programs = hasTool(words, ['ssh']) ? words.filter((word) => !word.includes('@')) : [programOf(words) ?? ''];
  if (programs.some((program) => nameOf(program).toLowerCase().includes('deploy'))) return true;
  if (hasTool(words, DEPLOY_TOOLS) && words.some((word) => isNamedLike(word, DEPLOY_NAMES))) return true;
  return DEPLOY_VERBS.some(([tools, ...groups]) => hasTool(words, tools) && groups.every((group) => words.some((word) => group.includes(word))));
}

function isDatabaseChange(words: readonly string[]): boolean {
  if (hasTool(words, DATABASE_TOOLS) || (words.includes('d1') && words.includes('execute'))) return true;
  return hasTool(words, MIGRATION_TOOLS) && words.some((word) => isNamedLike(word, ['migrat']));
}

function scriptNamesIn(words: readonly string[]): Array<string | undefined> {
  return words.flatMap((word, index) => {
    if (!PACKAGE_TOOLS.includes(nameOf(word))) return [];
    const next = words[index + 1];
    if (next === undefined || PACKAGE_SUBCOMMANDS.includes(next)) return [];
    return [next === 'run' ? words[index + 2] : next];
  });
}

class StepReader {
  private readonly scriptsRead = new Set<string>();

  constructor(private readonly rules: CommandRules, private readonly scripts: Scripts) {}

  stepsOf(command: string): Step[] {
    const configured = this.rules.deployCommand?.join(' ') ?? '';
    const isConfiguredDeploy = configured !== '' && command.includes(configured);
    return [
      ...(isConfiguredDeploy ? [DEPLOY] : []),
      ...(isReadExactly(command) ? [] : [UNSEEN]),
      ...possibleCommandsIn(command).flatMap((words) => this.stepsOfWords(words)),
    ];
  }

  private stepsOfWords(words: readonly string[]): Step[] {
    const steps: Step[] = [];
    if (isDeploy(words)) steps.push(DEPLOY);
    if (hasTool(words, ['gh']) && words.includes('merge')) steps.push(MERGE);
    if (hasTool(words, ['git']) && words.find((word) => GIT_SUBCOMMANDS.includes(word)) === 'push') steps.push({ finishesFirst: 'it is pushing its work', outlivesCommand: this.rules.pushesToMain });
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
    const scripts = this.changedDirectory ? {} : scriptsIn(rules.checkoutDir);
    const inBackground = background || id === undefined || BACKGROUND.test(text);
    const isKnownSafe = !inBackground && isSafeCommand(text, scripts);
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

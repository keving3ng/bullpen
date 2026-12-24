import { directoriesNamedIn, packageScriptOf } from './package-scripts.js';
import type { PackageScripts } from './package-scripts.js';
import { isTooLongToRead, runsInBackground, simpleCommandsOf } from './shell-command.js';
import type { StartedCommand } from './stream.js';

const DEPLOY_MENTION = /deploy|publish|rollout|rollback/i;
const DEPLOY_TOOL = /\b(?:kubectl|helm|terraform|tofu|pulumi|ansible-playbook|vercel|netlify|flyctl|docker-compose)\b/;
const CONTAINER_TOOL = /\b(?:docker|podman)\b/;
const CONTAINER_CHANGE = /\b(?:compose|run|start|restart|stop|kill|rm|push|service|stack|swarm|update)\b/;
const GITHUB_TOOL = /\bgh\b/;
const WORKFLOW_OR_RELEASE = /\b(?:workflow|release)\b/;
const MERGE = /\bmerge\b/;
const GIT_TOOL = /\bgit\b/;
const PUSH = /\bpush\b/;
const DATABASE_COMMAND = /\b(?:migrat\w*|alembic|psql|mysql|mariadb|sqlite3|pg_restore|dbmate|flyway|drizzle-kit|prisma|d1\s+execute|db:\w+)\b/i;
const SHELL = /^(?:\S*\/)?(?:ba|z|da)?sh(?=\s|$)/;
const SHELL_WITH_SCRIPT_FILE = /^\S+(?:\s+-[eux]+)*\s+[^-<\s]/;
const MAX_SCRIPTS_PER_COMMAND = 50;
const HIDDEN_COMMAND = /^["']?\$|^eval\b/;
const XARGS = /^xargs(?:\s+-[InPLd]\s+\S+|\s+-(?![InPLd]\s)\S+)*(?:\s+|$)/;

const TEST_OR_LINT_COMMAND = /^(?:(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|lint)|(?:npx\s+)?(?:eslint|vitest|jest|tsc)|node\s+--test)(?=\s|$)/;
const READING_COMMAND = /^(?:cat|ls|head|tail|wc|grep|rg|cd|pwd|echo|printf|mkdir|sleep|true|kubectl\s+(?:get|describe|logs)|helm\s+(?:list|status)|docker\s+(?:ps|images|logs|inspect)|gh\s+pr\s+(?:view|list|checks|diff|create))(?=\s|$)/;
const GIT_COMMAND_WITHOUT_PUSH = /^git(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|[^\s"'])+|--no-pager))*\s+(?:add|branch|checkout|commit|diff|fetch|log|merge|restore|rev-parse|show|stash|status|switch)(?=\s|$)/;
const PUSH_DRY_RUN = /^git\s+push\s+--dry-run(?=\s|$)/;
const HARMLESS_COMMANDS = [TEST_OR_LINT_COMMAND, READING_COMMAND, GIT_COMMAND_WITHOUT_PUSH, PUSH_DRY_RUN];

export interface UncuttableStepRules {
  deployCommand: readonly string[] | undefined;
  pushesToMain: boolean;
  scripts: PackageScripts;
}

type StepKind = 'deploy' | 'merge' | 'push' | 'unreadable' | 'database' | 'unknown';

const STEP_WORDS: Record<StepKind, string> = {
  deploy: 'it has started a deploy',
  merge: 'its pull request is set to merge',
  push: 'it is pushing its work',
  unreadable: 'it ran a command that Bullpen cannot check',
  database: 'it is changing a database',
  unknown: 'it is running a command that Bullpen cannot check',
};

const LASTING_KINDS: ReadonlySet<StepKind> = new Set(['deploy', 'merge', 'unreadable']);

const STEP_PATTERNS: ReadonlyArray<[StepKind, readonly RegExp[]]> = [
  ['deploy', [DEPLOY_MENTION]],
  ['deploy', [DEPLOY_TOOL]],
  ['deploy', [CONTAINER_TOOL, CONTAINER_CHANGE]],
  ['deploy', [GITHUB_TOOL, WORKFLOW_OR_RELEASE]],
  ['merge', [GITHUB_TOOL, MERGE]],
  ['push', [GIT_TOOL, PUSH]],
  ['database', [DATABASE_COMMAND]],
];

function isHarmless(command: string): boolean {
  return HARMLESS_COMMANDS.some((harmless) => harmless.test(command));
}

function isUnreadable(command: string): boolean {
  if (HIDDEN_COMMAND.test(command)) return true;
  if (XARGS.test(command)) return !isHarmless(command.replace(XARGS, ''));
  return SHELL.test(command) && !SHELL_WITH_SCRIPT_FILE.test(command);
}

interface Step {
  kind: StepKind;
  background: boolean;
}

function kindsOfSimpleCommand(command: string): StepKind[] {
  if (isUnreadable(command)) return ['unreadable'];
  if (XARGS.test(command)) return [];
  const kinds = STEP_PATTERNS.filter(([, patterns]) => patterns.every((pattern) => pattern.test(command))).map(([kind]) => kind);
  return kinds.length > 0 ? kinds : ['unknown'];
}

class CommandReader {
  private readonly scriptsRead = new Set<string>();

  constructor(private readonly rules: UncuttableStepRules) {}

  stepsOf(command: string, inBackground: boolean): Step[] {
    if (isTooLongToRead(command)) return [{ kind: 'unreadable', background: inBackground }];
    const background = inBackground || runsInBackground(command);
    const configured = this.rules.deployCommand?.join(' ') ?? '';
    const deploys: StepKind[] = configured !== '' && command.includes(configured) ? ['deploy'] : [];
    const directories = directoriesNamedIn(command);
    return [
      ...deploys.map((kind) => ({ kind, background })),
      ...simpleCommandsOf(command).flatMap((simple) => this.stepsOfSimpleCommand(simple, directories, background)),
    ];
  }

  private stepsOfSimpleCommand(command: string, directories: readonly string[], background: boolean): Step[] {
    if (isHarmless(command)) return [];
    const steps = kindsOfSimpleCommand(command).map((kind) => ({ kind, background }));
    const script = packageScriptOf(command);
    if (script === undefined) return steps;
    return [...steps.filter((step) => step.kind !== 'unknown'), ...this.stepsOfScript(script, directories, background)];
  }

  private stepsOfScript(name: string, directories: readonly string[], background: boolean): Step[] {
    if (this.scriptsRead.has(name)) return [];
    this.scriptsRead.add(name);
    if (this.scriptsRead.size > MAX_SCRIPTS_PER_COMMAND) return [{ kind: 'unreadable', background }];
    const commands = this.rules.scripts(name, directories);
    if (commands === undefined) return [{ kind: 'unreadable', background }];
    return commands.flatMap((command) => this.stepsOf(command, background));
  }
}

export class UncuttableSteps {
  private lasting: string | undefined;
  private readonly open = new Map<string, string>();

  started(command: StartedCommand, rules: UncuttableStepRules): void {
    for (const { kind, background } of new CommandReader(rules).stepsOf(command.command, command.background)) {
      const outlivesItsCommand = LASTING_KINDS.has(kind) || (kind === 'push' && rules.pushesToMain) || background;
      if (outlivesItsCommand || command.id === undefined) this.lasting ??= STEP_WORDS[kind];
      else this.open.set(command.id, STEP_WORDS[kind]);
    }
  }

  ended(toolId: string): void {
    this.open.delete(toolId);
  }

  attemptEnded(): void {
    this.open.clear();
  }

  current(): string | undefined {
    if (this.lasting !== undefined) return this.lasting;
    const [first] = this.open.values();
    return first;
  }
}

import type { StartedCommand } from './stream.js';

const LINE_CONTINUATION = /\\\n\s*/g;
const SHELL_SEPARATOR = /&&|\|\||[;|\n]|(?<![&>])&(?![&>])/;
const SHELL_BACKGROUND = /(?<![&>])&(?![&>])/;
const LEADING_SYNTAX = /^(?:[({!\s]|\w+=(?:"[^"]*"|'[^']*'|[^\s"'])*\s+)+/;

const DEPLOY_MENTION = /deploy|publish|rollout|rollback/i;
const CLUSTER_COMMAND = /\bkubectl\b/;
const PUSH_MENTION = /\bgit\b.*\bpush\b/;
const PULL_REQUEST_MERGE_COMMAND = /\bpr\s+merge\b/;
const DATABASE_COMMAND = /\b(?:migrat\w*|alembic|psql|mysql|mariadb|sqlite3|pg_restore|dbmate|flyway|drizzle-kit|prisma|d1\s+execute|db:\w+)\b/i;
const UNREADABLE_COMMAND = /^["']?\$|^(?:sudo\s+)?(?:eval\b|(?:ba|z|da)?sh(?:\s+-(?!c\b)\S+)*$)/;
const SCRIPT_COMMAND = /^(?:sudo\s+)?(?:(?:(?:ba|z|da)?sh|source|\.)\s+(?!-c\b)|\.{0,2}\/)\S/;

const RUNS_HIDDEN_INPUT = /\$\(|`|<\(|\b(?:xargs|eval)\b|(?:^|[|;&\n(])\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/;
const TEST_OR_LINT_COMMAND = /^(?:(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|lint)|(?:npx\s+)?(?:eslint|vitest|jest|tsc)|node\s+--test)(?=\s|$)/;
const READING_COMMAND = /^(?:cat|ls|head|tail|wc|grep|rg|cd|echo|printf|kubectl\s+(?:get|describe|logs))(?=\s|$)/;
const GIT_COMMAND_WITHOUT_PUSH = /^git(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|[^\s"'])+|--no-pager))*\s+(?:add|branch|checkout|commit|diff|fetch|log|merge|restore|rev-parse|show|stash|status|switch)(?=\s|$)/;
const PUSH_DRY_RUN = /^git\s+push\s+--dry-run(?=\s|$)/;
const HARMLESS_COMMANDS = [TEST_OR_LINT_COMMAND, READING_COMMAND, GIT_COMMAND_WITHOUT_PUSH, PUSH_DRY_RUN];

export interface UncuttableStepRules {
  deployCommand: readonly string[] | undefined;
  pushesToMain: boolean;
}

type StepKind = 'deploy' | 'merge' | 'push' | 'unreadable' | 'database' | 'script';

const STEP_WORDS: Record<StepKind, string> = {
  deploy: 'it has started a deploy',
  merge: 'its pull request is set to merge',
  push: 'it is pushing its work',
  unreadable: 'it ran a command that Bullpen cannot check',
  database: 'it is changing a database',
  script: 'it is running a script',
};

const LASTING_KINDS: ReadonlySet<StepKind> = new Set(['deploy', 'merge', 'unreadable']);

const STEP_PATTERNS: ReadonlyArray<[StepKind, RegExp]> = [
  ['deploy', DEPLOY_MENTION],
  ['deploy', CLUSTER_COMMAND],
  ['merge', PULL_REQUEST_MERGE_COMMAND],
  ['push', PUSH_MENTION],
  ['unreadable', UNREADABLE_COMMAND],
  ['database', DATABASE_COMMAND],
  ['script', SCRIPT_COMMAND],
];

function kindsOfPart(part: string, runsHiddenInput: boolean): StepKind[] {
  if (!runsHiddenInput && HARMLESS_COMMANDS.some((harmless) => harmless.test(part))) return [];
  return STEP_PATTERNS.filter(([, pattern]) => pattern.test(part)).map(([kind]) => kind);
}

function hasOpenQuote(part: string): boolean {
  return part.split('"').length % 2 === 0 || part.split("'").length % 2 === 0;
}

function stepKindsOf(command: string, rules: UncuttableStepRules): Set<StepKind> {
  const configured = rules.deployCommand?.join(' ') ?? '';
  const joined = command.replace(LINE_CONTINUATION, ' ');
  const split = joined.split(SHELL_SEPARATOR);
  const parts = (split.some(hasOpenQuote) ? [joined, ...split] : split).map((part) => part.trim().replace(LEADING_SYNTAX, ''));
  const runsHiddenInput = RUNS_HIDDEN_INPUT.test(joined);
  const kinds = new Set(parts.flatMap((part) => kindsOfPart(part, runsHiddenInput)));
  if (configured !== '' && command.includes(configured)) kinds.add('deploy');
  return kinds;
}

export class UncuttableSteps {
  private lasting: string | undefined;
  private readonly open = new Map<string, string>();

  started(command: StartedCommand, rules: UncuttableStepRules): void {
    const inBackground = command.background || SHELL_BACKGROUND.test(command.command);
    for (const kind of stepKindsOf(command.command, rules)) {
      const outlivesItsCommand = LASTING_KINDS.has(kind) || (kind === 'push' && rules.pushesToMain) || inBackground;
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

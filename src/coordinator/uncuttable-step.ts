import type { StartedCommand } from './stream.js';

const SHELL_SEPARATOR = /&&|\|\||[;|\n]/;
const SHELL_BACKGROUND = /(?<![&>])&(?![&>])/;
const LEADING_ASSIGNMENTS = /^(?:\w+=\S*\s+)+/;
const GIT_COMMAND = /^git\s/;
const DEPLOY_TOOL_COMMAND = /\b(?:npm|pnpm|yarn|npx|wrangler|keg|manta|kubectl|flyctl|vercel|kegrun)\b.*\s(?!\S*[/.])\S*deploy/i;
const DEPLOY_SCRIPT_COMMAND = /^(?:\S*deploy|(?:bash|sh|zsh|make|just|ssh|sudo)\s.*deploy)/i;
const PUSH_COMMAND = /\bgit(?:\s+-\S+(?:\s+[^\s-]\S*)?)*\s+push\b(?!.*--dry-run)/;
const PULL_REQUEST_MERGE_COMMAND = /\bgh\s+pr\s+merge\b/;
const DATABASE_COMMAND = /\b(?:migrat\w*|alembic|psql|mysql|mariadb|sqlite3|pg_restore|dbmate|flyway|drizzle-kit|prisma|d1\s+execute|db:\w+)\b/i;

export interface UncuttableStepRules {
  deployCommand: readonly string[] | undefined;
  pushesToMain: boolean;
}

type StepKind = 'deploy' | 'merge' | 'push' | 'database';

const STEP_WORDS: Record<StepKind, string> = {
  deploy: 'it has started a deploy',
  merge: 'its pull request is set to merge',
  push: 'it is pushing its work',
  database: 'it is changing a database',
};

function kindsOfSimpleCommand(command: string): StepKind[] {
  const kinds: StepKind[] = [];
  if (PULL_REQUEST_MERGE_COMMAND.test(command)) kinds.push('merge');
  if (PUSH_COMMAND.test(command)) kinds.push('push');
  if (GIT_COMMAND.test(command)) return kinds;
  if (DEPLOY_TOOL_COMMAND.test(command) || DEPLOY_SCRIPT_COMMAND.test(command)) kinds.push('deploy');
  if (DATABASE_COMMAND.test(command)) kinds.push('database');
  return kinds;
}

function stepKindsOf(command: string, rules: UncuttableStepRules): Set<StepKind> {
  const configured = rules.deployCommand?.join(' ') ?? '';
  const simpleCommands = command.split(SHELL_SEPARATOR).map((part) => part.trim().replace(LEADING_ASSIGNMENTS, ''));
  const kinds = new Set(simpleCommands.flatMap(kindsOfSimpleCommand));
  if (configured !== '' && command.includes(configured)) kinds.add('deploy');
  return kinds;
}

export class UncuttableSteps {
  private lasting: string | undefined;
  private readonly open = new Map<string, string>();

  started(command: StartedCommand, rules: UncuttableStepRules): void {
    const inBackground = command.background || SHELL_BACKGROUND.test(command.command);
    for (const kind of stepKindsOf(command.command, rules)) {
      const outlivesItsCommand = kind === 'deploy' || kind === 'merge' || (kind === 'push' && rules.pushesToMain) || inBackground;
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

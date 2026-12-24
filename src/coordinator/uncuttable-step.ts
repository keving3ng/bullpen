import type { StartedCommand } from './stream.js';

const DEPLOY_TOOL_COMMAND = /\b(?:npm|pnpm|yarn|npx|wrangler|keg|manta|kubectl|flyctl|vercel|kegrun)\b[^;&|\n]*\bdeploy/i;
const PUSH_COMMAND = /\bgit\b[^;&|\n]*\bpush\b/;
const DATABASE_COMMAND = /\b(?:migrat\w*|alembic|psql|mysql|mariadb|sqlite3|pg_restore|dbmate|flyway|drizzle-kit|prisma|d1\s+execute|db:\w+)\b/i;

export interface UncuttableStepRules {
  deployCommand: readonly string[] | undefined;
  pushesToMain: boolean;
}

type StepKind = 'deploy' | 'push' | 'database';

const STEP_WORDS: Record<StepKind, string> = {
  deploy: 'it has started a deploy',
  push: 'it is pushing its work',
  database: 'it is changing a database',
};

function stepKindsOf(command: string, rules: UncuttableStepRules): StepKind[] {
  const configured = rules.deployCommand;
  const isConfiguredDeploy = configured !== undefined && configured.length > 0 && command.includes(configured.join(' '));
  const kinds: StepKind[] = [];
  if (isConfiguredDeploy || DEPLOY_TOOL_COMMAND.test(command)) kinds.push('deploy');
  if (PUSH_COMMAND.test(command)) kinds.push('push');
  if (DATABASE_COMMAND.test(command)) kinds.push('database');
  return kinds;
}

export class UncuttableSteps {
  private lasting: string | undefined;
  private readonly open = new Map<string, string>();

  started(command: StartedCommand, rules: UncuttableStepRules): void {
    for (const kind of stepKindsOf(command.command, rules)) {
      const outlivesItsCommand = kind === 'deploy' || (kind === 'push' && rules.pushesToMain) || command.background;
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

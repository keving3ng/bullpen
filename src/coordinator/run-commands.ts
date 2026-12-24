import { join } from 'node:path';
import { isRecord } from '../errors.js';
import { realFsOps } from '../fs-ops.js';
import type { StartedCommand } from './stream.js';

const SAFE_READ = /^(?:cat|head|tail|wc|ls|pwd|grep|rg)(?: (?!-)[\w./@-]+)*$/;
const SAFE_GIT_READ = /^git (?:status|log|diff|show)(?: (?!-)[\w./@~^-]+)*$/;
const REPO_CHECK = /^npm (?:run )?(test)$|^npm run (lint|build)$/;
const RISKY_SCRIPT = /deploy|publish|release|migrat|push|merge|roll(?:out|back)|\b(?:npm|npx|pnpm|yarn|bun|docker|kubectl|helm|terraform|ssh|curl|psql|mysql|sqlite3|prisma|alembic)\b|[$`]/i;
const DIRECTORY_CHANGE = /\b(?:cd|pushd|popd)\b/;
const BACKGROUND = /(?<![&>])&(?![&>])/;

const DEPLOYS: readonly RegExp[] = [
  /\b(?:npm|npx|pnpm|yarn|bun|wrangler|keg|manta|kegrun|vercel|netlify|flyctl)\s[^;&|\n]*(?<![\w./-])[\w:-]*(?:deploy|publish|rollback)[\w:-]*(?![\w./-])/i,
  /(?:^|[;&|(\n][^\S\n]*|\b(?:bash|sh|zsh|sudo|exec|timeout \d+|ssh \S+) +)[\w./~-]*deploy[\w-]*(?:\.\w+)?(?=$|[\s;&|)"'])/i,
  /\bkubectl\s[^;&|\n]*\b(?:apply|create|delete|patch|replace|rollout|scale|set)\b/,
  /\bhelm\s[^;&|\n]*\b(?:install|rollback|uninstall|upgrade)\b/,
  /\b(?:terraform|tofu|pulumi)\s[^;&|\n]*\b(?:apply|destroy|up)\b/,
  /\bdocker[ -]compose\s[^;&|\n]*\b(?:down|restart|start|stop|up)\b/,
];
const MERGE = /\bgh\s[^;&|\n]*\bmerge\b/;
const PUSH = /\bgit\s+(?!(?:commit|stash|log|show|grep)\b)[^;&|\n]*\bpush\b/;
const DATABASE = /\b(?:alembic|psql|mysql|mariadb|sqlite3|pg_restore|dbmate|flyway|drizzle-kit|prisma|d1\s+execute)\s|\b(?:npm|npx|pnpm|yarn|bun|node|python3?|php|rails|rake)\s[^;&|\n]*(?<![\w./-])[\w:-]*migrat[\w:-]*(?![\w./-])/i;

const MAX_LINE_CHARS = 5_000;
const MAX_COMMAND_CHARS = 50_000;
const MAX_PACKAGE_FILE_BYTES = 200_000;

export interface CommandRules {
  deployCommand: readonly string[] | undefined;
  pushesToMain: boolean;
  checkoutDir: string;
}

interface RunningCommand {
  text: string;
  finishesFirst: string | undefined;
  isKnownSafe: boolean;
}

interface RecognisedStep {
  finishesFirst: string | undefined;
  outlivesCommand: boolean;
}

function isTooLong(command: string): boolean {
  return command.length > MAX_COMMAND_CHARS || command.split('\n').some((line) => line.length > MAX_LINE_CHARS);
}

function recognisedStep(command: string, rules: CommandRules): RecognisedStep {
  const configured = rules.deployCommand?.join(' ') ?? '';
  const isConfiguredDeploy = configured !== '' && command.includes(configured);
  if (isConfiguredDeploy || DEPLOYS.some((deploy) => deploy.test(command))) return { finishesFirst: 'it has started a deploy', outlivesCommand: true };
  if (MERGE.test(command)) return { finishesFirst: 'its pull request is set to merge', outlivesCommand: true };
  if (PUSH.test(command)) return { finishesFirst: 'it is pushing its work', outlivesCommand: rules.pushesToMain };
  return { finishesFirst: DATABASE.test(command) ? 'it is changing a database' : undefined, outlivesCommand: false };
}

function isHarmlessScript(name: string, checkoutDir: string): boolean {
  let manifest: unknown;
  try {
    const text = realFsOps.readFile(join(checkoutDir, 'package.json'), MAX_PACKAGE_FILE_BYTES);
    if (Buffer.byteLength(text) >= MAX_PACKAGE_FILE_BYTES) return false;
    manifest = JSON.parse(text);
  } catch {
    return false;
  }
  const scripts = isRecord(manifest) ? manifest['scripts'] : undefined;
  if (!isRecord(scripts) || typeof scripts[name] !== 'string') return false;
  return [`pre${name}`, name, `post${name}`].every((script) => !RISKY_SCRIPT.test(String(scripts[script] ?? '')));
}

export class RunCommands {
  private readonly open = new Map<string, RunningCommand>();
  private readonly lasting: RunningCommand[] = [];
  private changedDirectory = false;

  started({ id, command, background }: StartedCommand, rules: CommandRules): void {
    const text = command.trim();
    const tooLong = isTooLong(text);
    const inBackground = background || tooLong || BACKGROUND.test(text);
    if (!inBackground && this.isKnownSafe(text, rules.checkoutDir)) {
      if (id !== undefined) this.open.set(id, { text, finishesFirst: undefined, isKnownSafe: true });
      return;
    }
    this.changedDirectory ||= tooLong || DIRECTORY_CHANGE.test(text);
    const step = tooLong ? { finishesFirst: undefined, outlivesCommand: true } : recognisedStep(text, rules);
    const running = { text, finishesFirst: step.finishesFirst, isKnownSafe: false };
    if (step.outlivesCommand || inBackground || id === undefined) this.lasting.push(running);
    else this.open.set(id, running);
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

  notKnownSafe(): string | undefined {
    const texts = this.running().filter((command) => !command.isKnownSafe).map((command) => command.text);
    return texts.length === 0 ? undefined : [...new Set(texts)].join('; ');
  }

  private running(): RunningCommand[] {
    return [...this.lasting, ...this.open.values()];
  }

  private isKnownSafe(command: string, checkoutDir: string): boolean {
    if (SAFE_READ.test(command) || SAFE_GIT_READ.test(command)) return true;
    const check = REPO_CHECK.exec(command);
    const script = check?.[1] ?? check?.[2];
    return script !== undefined && !this.changedDirectory && isHarmlessScript(script, checkoutDir);
  }
}

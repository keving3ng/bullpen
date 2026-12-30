import type { DatabaseSync } from 'node:sqlite';
import { deliveryModeOf, githubTokenSecretOf } from '../../config.js';
import type { GithubTokenSecretName, ProjectConfig } from '../../config.js';
import { errorMessage } from '../../errors.js';
import { countActiveAgentRunsOfTarget, countRunningRunsOfTarget } from '../../store/agent-runs.js';
import { doesBeckwithTakeRuns, liveBeckwithRunLimit } from '../../usage/live-limits.js';
import { BECKWITH_REVIEWED_PROJECT_NAMES } from './beckwith-projects.js';
import { isBackingOff } from './container-hold.js';
import type { Job } from './contract.js';
import { BECKWITH } from './launchers.js';
import type { RemoteRuntime } from './remote-attempt.js';

const POLL_FRESH_MS = 60_000;
const REPORT_WORK_TYPES: ReadonlySet<string> = new Set(['research', 'proposal']);
const CODE_WORK_TYPES: ReadonlySet<string> = new Set(['planned', 'experimental']);
const CLAUDE_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';
const GITHUB_ENV = 'GITHUB_TOKEN';
const WITHHELD_ENV_PREFIX = 'KEG_';

type BeckwithSecretName = 'claude-oauth-token-beckwith' | 'github-token-beckwith';

interface BeckwithSecrets {
  claude: string;
  github: string;
}

function beckwithJob(job: Job, secrets: BeckwithSecrets): Job {
  const env = Object.fromEntries(Object.entries(job.env).filter(([name]) => !name.startsWith(WITHHELD_ENV_PREFIX)));
  return { ...job, env, secretEnv: { [CLAUDE_ENV]: secrets.claude, [GITHUB_ENV]: secrets.github } };
}

export interface BeckwithTarget {
  bullpenPushes: boolean;
}

interface BeckwithDeps {
  db: DatabaseSync;
  projects: readonly string[];
  guardedReady: boolean;
  runtime: RemoteRuntime | undefined;
  readSecret: (name: BeckwithSecretName | 'claude-oauth-token' | GithubTokenSecretName) => Promise<string | undefined>;
  now: () => Date;
}

export class BeckwithPlacement {
  constructor(private readonly deps: BeckwithDeps) {}

  considers(projectName: string): boolean {
    return this.deps.runtime !== undefined && this.deps.projects.includes(projectName);
  }

  targetFor(project: ProjectConfig, workType: string | undefined): BeckwithTarget | undefined {
    if (workType === undefined || !this.considers(project.name) || !this.hasRoom()) return undefined;
    if (REPORT_WORK_TYPES.has(workType)) return { bullpenPushes: false };
    return CODE_WORK_TYPES.has(workType) && this.takesCode(project) ? { bullpenPushes: true } : undefined;
  }

  async place(project: ProjectConfig, workType: string | undefined, warn: (message: string) => void): Promise<BeckwithTarget | undefined> {
    const target = this.targetFor(project, workType);
    if (target === undefined) return undefined;
    try {
      await this.secretsFor(project);
      return target;
    } catch (error) {
      warn(`the run stays on jonas: ${errorMessage(error)}`);
      return undefined;
    }
  }

  async jobFor(project: ProjectConfig): Promise<(job: Job) => Job> {
    const secrets = await this.secretsFor(project);
    return (job) => beckwithJob(job, secrets);
  }

  private takesCode(project: ProjectConfig): boolean {
    if (!this.deps.guardedReady || project.kind === 'docs' || project.sideBranch === true || project.prototype !== undefined) return false;
    if (BECKWITH_REVIEWED_PROJECT_NAMES.has(project.name)) return true;
    if (project.deploy.kind === 'keg') return false;
    return project.deploy.kind === 'none' || deliveryModeOf(project) === 'pr';
  }

  private hasRoom(): boolean {
    const { db, runtime } = this.deps;
    const now = this.deps.now();
    if (!doesBeckwithTakeRuns(db, now) || isBackingOff(db, now, BECKWITH)) return false;
    const polledAtMs = runtime?.intake.readyPollAt?.(BECKWITH);
    if (polledAtMs === undefined || now.getTime() - polledAtMs > POLL_FRESH_MS) return false;
    return Math.max(countRunningRunsOfTarget(db, BECKWITH), countActiveAgentRunsOfTarget(db, BECKWITH)) < liveBeckwithRunLimit(db);
  }

  private async secretsFor(project: ProjectConfig): Promise<BeckwithSecrets> {
    const claude = await this.deps.readSecret('claude-oauth-token-beckwith');
    const github = await this.deps.readSecret('github-token-beckwith');
    if (claude === undefined || github === undefined) throw new Error('a beckwith secret is not saved');
    const ownClaude = await this.deps.readSecret('claude-oauth-token');
    const ownGithub = await this.deps.readSecret(githubTokenSecretOf(project));
    if (claude === ownClaude || github === ownGithub) throw new Error('a beckwith secret is a copy of the one this project uses here');
    return { claude, github };
  }
}

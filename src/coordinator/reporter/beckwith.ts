import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchTicket } from '../../clients/workbench.js';
import { githubTokenSecretOf } from '../../config.js';
import type { GithubTokenSecretName, ProjectConfig } from '../../config.js';
import { withTimeout } from '../../async.js';
import { errorMessage } from '../../errors.js';
import { countActiveAgentRunsOfTarget, countRunningRunsOfTarget } from '../../store/agent-runs.js';
import { doesBeckwithTakeRuns, liveBeckwithRunLimit } from '../../usage/live-limits.js';
import { deployScheduledRecently, hasUndeployedPush, mayRedeploy, openDeployIntent } from '../deploy-retry.js';
import type { RedeployBar } from '../deploy-retry.js';
import { BECKWITH_REVIEWED_PROJECT_NAMES, deploysAfterBeckwithPush } from './beckwith-projects.js';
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
const REPO_ACCESS_TTL_MS = 5 * 60_000;
const REPO_ACCESS_TIMEOUT_MS = 10_000;
const JONAS_CODE_WORKBENCH_PROJECTS: ReadonlySet<string> = new Set(['infra', 'agentconfig', 'gauntlet']);
const JONAS_CODE_PROJECTS: ReadonlySet<string> = new Set(['keg-config', 'gauntlet']);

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
  isBarred: RedeployBar;
  isProtected: (project: ProjectConfig) => boolean;
  readsRepo: (project: ProjectConfig, token: string) => Promise<boolean>;
  warn: (project: string, message: string) => void;
}

interface RepoAccess {
  readable: boolean;
  checkedAtMs: number;
}

export class BeckwithPlacement {
  private readonly access = new Map<string, RepoAccess>();

  constructor(private readonly deps: BeckwithDeps) {}

  considers(projectName: string): boolean {
    return this.deps.runtime !== undefined && this.deps.projects.includes(projectName);
  }

  targetFor(project: ProjectConfig, workType: string | undefined, ticket?: WorkbenchTicket): BeckwithTarget | undefined {
    return this.access.get(project.repo)?.readable === true ? this.eligibleTargetFor(project, workType, ticket) : undefined;
  }

  async checkAccess(project: ProjectConfig): Promise<void> {
    if (!this.considers(project.name) || !this.hasRoom()) return;
    const checkedAtMs = this.deps.now().getTime();
    const last = this.access.get(project.repo);
    if (last !== undefined && checkedAtMs - last.checkedAtMs < REPO_ACCESS_TTL_MS) return;
    let token: string;
    try {
      token = (await this.secretsFor(project)).github;
    } catch {
      this.access.delete(project.repo);
      return;
    }
    const readable = await this.canRead(project, token, last?.readable !== false);
    this.access.set(project.repo, { readable, checkedAtMs });
  }

  async place(project: ProjectConfig, ticket: WorkbenchTicket, warn: (message: string) => void): Promise<BeckwithTarget | undefined> {
    if (this.eligibleTargetFor(project, ticket.workType, ticket) === undefined) return undefined;
    try {
      await this.secretsFor(project);
    } catch (error) {
      warn(`the run stays on jonas: ${errorMessage(error)}`);
      return undefined;
    }
    await this.checkAccess(project);
    return this.targetFor(project, ticket.workType, ticket);
  }

  private eligibleTargetFor(project: ProjectConfig, workType: string | undefined, ticket: WorkbenchTicket | undefined): BeckwithTarget | undefined {
    if (workType === undefined || !this.considers(project.name) || !this.hasRoom()) return undefined;
    if (ticket !== undefined && openDeployIntent(this.deps.db, ticket.id) !== undefined) return undefined;
    if (REPORT_WORK_TYPES.has(workType)) return { bullpenPushes: false };
    if (!CODE_WORK_TYPES.has(workType) || !this.takesCode(project)) return undefined;
    return ticket === undefined || this.mayDeployLater(project, ticket) ? { bullpenPushes: true } : undefined;
  }

  private mayDeployLater(project: ProjectConfig, ticket: WorkbenchTicket): boolean {
    if (!deploysAfterBeckwithPush(project)) return true;
    return mayRedeploy(project, ticket, this.deps.isBarred)
      && !deployScheduledRecently(this.deps.db, ticket.id, this.deps.now())
      && !hasUndeployedPush(this.deps.db, project.name, ticket.id);
  }

  private async canRead(project: ProjectConfig, token: string, warnIfNot: boolean): Promise<boolean> {
    let why = 'git ls-remote with the beckwith token did not succeed';
    try {
      if (await withTimeout(this.deps.readsRepo(project, token), REPO_ACCESS_TIMEOUT_MS, 'git ls-remote')) return true;
    } catch (error) {
      why = errorMessage(error);
    }
    if (warnIfNot) this.deps.warn(project.name, `runs stay on jonas: could not confirm that beckwith can read the repository (${why})`);
    return false;
  }

  async jobFor(project: ProjectConfig): Promise<(job: Job) => Job> {
    const secrets = await this.secretsFor(project);
    return (job) => beckwithJob(job, secrets);
  }

  private takesCode(project: ProjectConfig): boolean {
    if (!this.deps.guardedReady || project.kind === 'docs' || project.sideBranch === true || project.prototype !== undefined) return false;
    if (BECKWITH_REVIEWED_PROJECT_NAMES.has(project.name)) return true;
    if (this.deps.isProtected(project) || JONAS_CODE_PROJECTS.has(project.name) || JONAS_CODE_WORKBENCH_PROJECTS.has(project.workbenchProject)) return false;
    return project.deploy.kind !== 'keg' || deploysAfterBeckwithPush(project);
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

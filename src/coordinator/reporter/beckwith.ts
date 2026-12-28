import type { DatabaseSync } from 'node:sqlite';
import { errorMessage } from '../../errors.js';
import { SecretError } from '../../secrets.js';
import type { SecretName } from '../../secrets.js';
import { countActiveAgentRunsOfTarget } from '../../store/agent-runs.js';
import { isSprintNow } from '../../usage/live-limits.js';
import { isBackingOff } from './container-hold.js';
import type { Job } from './contract.js';
import { BECKWITH } from './launchers.js';
import type { RemoteRuntime } from './remote-attempt.js';

const POLL_FRESH_MS = 60_000;
const MAX_ACTIVE_RUNS = 3;
const ELIGIBLE_WORK_TYPES: ReadonlySet<string> = new Set(['research', 'proposal']);
const CLAUDE_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';
const GITHUB_ENV = 'GITHUB_TOKEN';
const WITHHELD_ENV_PREFIX = 'KEG_';

interface PlacementFacts {
  sprint: boolean;
  listed: boolean;
  workType: string | undefined;
  offSubscription: boolean;
  polledAtMs: number | undefined;
  nowMs: number;
  activeRuns: number;
}

function placesOnBeckwith(facts: PlacementFacts): boolean {
  if (!facts.sprint || !facts.listed || facts.offSubscription) return false;
  if (facts.workType === undefined || !ELIGIBLE_WORK_TYPES.has(facts.workType)) return false;
  if (facts.polledAtMs === undefined || facts.nowMs - facts.polledAtMs > POLL_FRESH_MS) return false;
  return facts.activeRuns < MAX_ACTIVE_RUNS;
}

interface BeckwithSecrets {
  claude: string;
  github: string;
}

function beckwithJob(job: Job, secrets: BeckwithSecrets): Job {
  const env = Object.fromEntries(Object.entries(job.env).filter(([name]) => !name.startsWith(WITHHELD_ENV_PREFIX)));
  return { ...job, env, secretEnv: { [CLAUDE_ENV]: secrets.claude, [GITHUB_ENV]: secrets.github } };
}

export interface BeckwithSlot {
  target: string;
  job: (job: Job) => Job;
  release: () => void;
}

interface BeckwithRequest {
  project: string;
  workType: string | undefined;
  offSubscription: boolean;
  env: Record<string, string>;
  warn: (message: string) => void;
}

interface BeckwithDeps {
  db: DatabaseSync;
  projects: readonly string[];
  runtime: RemoteRuntime | undefined;
  readSecret: (name: SecretName) => Promise<string>;
  now: () => Date;
}

export class BeckwithPlacement {
  private reserved = 0;

  constructor(private readonly deps: BeckwithDeps) {}

  async slotFor(request: BeckwithRequest): Promise<BeckwithSlot | undefined> {
    if (!this.isEligible(request)) return undefined;
    const secrets = await this.secretsFor(request);
    if (secrets === undefined || !this.isEligible(request)) return undefined;
    this.reserved += 1;
    let held = true;
    return {
      target: BECKWITH,
      job: (job) => beckwithJob(job, secrets),
      release: () => {
        if (held) this.reserved -= 1;
        held = false;
      },
    };
  }

  private isEligible({ project, workType, offSubscription }: BeckwithRequest): boolean {
    const { db, projects, runtime } = this.deps;
    if (runtime === undefined || !projects.includes(project)) return false;
    const now = this.deps.now();
    if (isBackingOff(db, now, BECKWITH)) return false;
    return placesOnBeckwith({
      sprint: isSprintNow(db, now),
      listed: true,
      workType,
      offSubscription,
      polledAtMs: runtime.intake.readyPollAt?.(BECKWITH),
      nowMs: now.getTime(),
      activeRuns: countActiveAgentRunsOfTarget(db, BECKWITH) + this.reserved,
    });
  }

  private async secretsFor({ env, warn }: BeckwithRequest): Promise<BeckwithSecrets | undefined> {
    try {
      const claude = await this.deps.readSecret('claude-oauth-token-beckwith');
      const github = await this.deps.readSecret('github-token-beckwith');
      if (claude !== env[CLAUDE_ENV] && github !== env[GITHUB_ENV]) return { claude, github };
      warn('a beckwith secret is a copy of the one this run uses here, so the run stays on jonas');
    } catch (error) {
      if (!(error instanceof SecretError && error.code === 'vault_secret_missing')) {
        warn(`could not read the beckwith secrets, so the run stays on jonas: ${errorMessage(error)}`);
      }
    }
    return undefined;
  }
}

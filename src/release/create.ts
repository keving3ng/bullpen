import { rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { KegMinterClient } from '../clients/keg.js';
import type { WorkbenchClient } from '../clients/workbench.js';
import type { AppConfig, ProjectConfig } from '../config.js';
import type { GitRunner } from '../coordinator/worktree.js';
import type { QueryFn } from '../leon/agent.js';
import { readSelfDeployRecord } from '../coordinator/self-deploy-record.js';
import { realFsOps } from '../fs-ops.js';
import type { Notice } from '../messaging/notifier.js';
import { getSelfDeploy, lastSucceededCommit, liveReleaseCommit, SELF_DEPLOY_SERVICE } from '../selfdeploy/submit.js';
import type { KegConnection } from '../selfdeploy/submit.js';
import type { Attest } from '../selfdeploy/reviewer-attestation.js';
import type { Redactor } from '../store/redact.js';
import type { UsageRowSink } from '../usage/usage-rows.js';
import { CANDIDATE_BRANCH_PREFIX } from './candidate.js';
import { landedTickets } from './landed.js';
import { mainCommitsSince } from './history.js';
import { ReleaseJob } from './job.js';
import { hasTestMemory } from './test-memory.js';
import { createCloseJudge } from './judge.js';
import { CREDENTIAL_TTL_SECONDS } from './store.js';
import type { ReleaseJobDeps, ReleaseKeg } from './job.js';
import { removeWorkspace, runReleaseSelfDeploy, workspaceIds } from './workspace.js';

const EVERY_SELF_DEPLOY_SINCE = new Date(0).toISOString();

export interface ReleaseJobOptions {
  db: DatabaseSync;
  redactor: Redactor;
  config: AppConfig;
  supervisor: ReleaseJobDeps['supervisor'];
  kegMinter: Pick<KegMinterClient, 'mintCredential' | 'revokeCredential' | 'listSelfDeploys' | 'releaseBranchPrefix'>;
  minterAgent: string;
  usageRows?: UsageRowSink;
  readMinterToken: () => Promise<string | undefined>;
  fetch: typeof fetch;
  trustedGit: GitRunner;
  workbench: Pick<WorkbenchClient, 'getTicket' | 'getTicketState' | 'listTasks' | 'updateTicket' | 'createTicket' | 'comment'>;
  isTrustedAnchor: ReleaseJobDeps['isTrustedAnchor'];
  autonomyAllowed: ReleaseJobDeps['autonomyAllowed'];
  notify: (notice: Notice) => Promise<unknown>;
  recordLiveRelease: ReleaseJobDeps['recordLiveRelease'];
  judgeQuery: QueryFn;
  attest: Attest;
  onHoldLifted: () => void;
}

export async function releaseProjectActive(workbench: Pick<WorkbenchClient, 'listProjects'>, projects: readonly ProjectConfig[]): Promise<boolean> {
  const own = projects.find((project) => project.name === SELF_DEPLOY_SERVICE);
  if (own === undefined) return false;
  const status = (await workbench.listProjects()).find((project) => project.id === own.workbenchProject)?.status;
  return status === undefined || status === 'active';
}

function createReleaseKeg(options: ReleaseJobOptions): ReleaseKeg {
  const minterToken = async (): Promise<string> => {
    const token = await options.readMinterToken();
    if (token === undefined) throw new Error('the Keg minter token is not in the vault');
    return token;
  };
  const connection = async (): Promise<KegConnection> => ({
    kegUrl: options.config.kegUrl,
    agent: options.minterAgent,
    token: await minterToken(),
  });
  const selfDeploys: ReleaseKeg['selfDeploys'] = async () => options.kegMinter.listSelfDeploys(EVERY_SELF_DEPLOY_SINCE, await minterToken());
  return {
    selfDeploys,
    liveCommit: async () => {
      try {
        return await liveReleaseCommit(await connection(), options.fetch);
      } catch {
        return lastSucceededCommit(
          (await selfDeploys()).flatMap((row) => (row.commitSha === null ? [] : [{ state: row.state, commitSha: row.commitSha }])),
        );
      }
    },
    selfDeploy: async (id) => getSelfDeploy(await connection(), id, options.fetch),
    mint: async (anchor, subject) => {
      const request = {
        service: SELF_DEPLOY_SERVICE,
        subject,
        ttlSeconds: CREDENTIAL_TTL_SECONDS,
        workbenchTaskId: anchor,
      };
      return options.kegMinter.mintCredential(request, await minterToken());
    },
    revoke: async (id) => options.kegMinter.revokeCredential(id, await minterToken()),
    takesReleaseBranches: async () => (await options.kegMinter.releaseBranchPrefix(await minterToken())) === CANDIDATE_BRANCH_PREFIX,
  };
}

export function createReleaseJob(options: ReleaseJobOptions): ReleaseJob | undefined {
  const { config } = options;
  const project = config.projects.find((candidate) => candidate.name === SELF_DEPLOY_SERVICE);
  if (project?.deploy.kind !== 'keg' || project.deploy.kegService !== SELF_DEPLOY_SERVICE) return undefined;
  return new ReleaseJob({
    db: options.db,
    redactor: options.redactor,
    now: () => new Date(),
    kegUrl: config.kegUrl,
    tz: config.tz,
    failoverCaps: config.failoverCaps,
    projectName: project.name,
    supervisor: options.supervisor,
    onHoldLifted: options.onHoldLifted,
    keg: createReleaseKeg(options),
    workbench: options.workbench,
    recordLiveRelease: options.recordLiveRelease,
    judge: createCloseJudge({ db: options.db, redactor: options.redactor, git: options.trustedGit, query: options.judgeQuery }),
    landedAt: async (bundle, head) => {
      const unfinished = await options.workbench.listTasks(project.workbenchProject, 'active');
      return landedTickets(options.trustedGit, bundle.dir, head, unfinished.map((ticket) => ticket.id));
    },
    workbenchProject: project.workbenchProject,
    autonomyAllowed: options.autonomyAllowed,
    ...(options.usageRows === undefined ? {} : { usageRows: options.usageRows }),
    isTrustedAnchor: async (ticket) => ticket.projectId === project.workbenchProject && (await options.isTrustedAnchor(ticket)),
    commitsSince: (bundle, base) => mainCommitsSince(options.trustedGit, bundle.dir, base),
    run: (input, signal) =>
      runReleaseSelfDeploy(realFsOps, {
        ...input,
        attest: options.attest,
        dataDir: config.dataDir,
        user: config.coordUser,
        testUser: config.releaseTestUser,
        signal,
      }),
    readRecord: readSelfDeployRecord,
    workspaceIds: () => workspaceIds(config.dataDir),
    removeWorkspace: (releaseId) => removeWorkspace(config.dataDir, releaseId, config.releaseTestUser ?? config.coordUser),
    ...(config.releaseTestUser === undefined ? {} : { testsBesideRuns: hasTestMemory }),
    removeBundle: (bundle) => rmSync(bundle.dir, { recursive: true, force: true }),
    dataDir: config.dataDir,
    notify: options.notify,
  });
}

/**
 * BULLPEN-163: builds the release job from Bullpen's own parts (app.ts): Keg through the minter token, git as Bullpen
 * for main's history, the coord user for the workspace, and dispatch's trust rule for the anchor ticket.
 */
import { rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { KegMinterClient } from '../clients/keg.js';
import type { WorkbenchClient } from '../clients/workbench.js';
import type { AppConfig, ProjectConfig } from '../config.js';
import type { GitRunner } from '../coordinator/worktree.js';
import { readSelfDeployRecord } from '../coordinator/self-deploy-record.js';
import { realFsOps } from '../fs-ops.js';
import type { Notice } from '../messaging/notifier.js';
import { getSelfDeploy, lastSucceededCommit, liveReleaseCommit, SELF_DEPLOY_SERVICE } from '../selfdeploy/submit.js';
import type { KegConnection } from '../selfdeploy/submit.js';
import type { Redactor } from '../store/redact.js';
import { mainCommitsSince } from './history.js';
import { ReleaseJob } from './job.js';
import type { ReleaseJobDeps, ReleaseKeg } from './job.js';
import { removeWorkspace, runReleaseSelfDeploy } from './workspace.js';

/** Long enough for the clone, install, tests, reviewer and submit (the run revokes it right after). */
const CREDENTIAL_TTL_SECONDS = 7200;
/** The list's lower bound: the epoch, so Keg's whole list (its own limit) is read. */
const EVERY_SELF_DEPLOY_SINCE = new Date(0).toISOString();

export interface ReleaseJobOptions {
  db: DatabaseSync;
  redactor: Redactor;
  config: AppConfig;
  supervisor: ReleaseJobDeps['supervisor'];
  kegMinter: Pick<KegMinterClient, 'mintCredential' | 'revokeCredential' | 'listSelfDeploys'>;
  minterAgent: string;
  readMinterToken: () => Promise<string | undefined>;
  fetch: typeof fetch;
  trustedGit: GitRunner;
  workbench: Pick<WorkbenchClient, 'getTicket' | 'getTicketState' | 'updateTicket' | 'createTicket'>;
  /** Dispatch's trust rule for a bullpen ticket (app.ts wires refuseUntrustedSelfTicket). */
  isTrustedAnchor: ReleaseJobDeps['isTrustedAnchor'];
  /** Directive #0 active and the Workbench project active (app.ts). */
  autonomyAllowed: ReleaseJobDeps['autonomyAllowed'];
  notify: (notice: Notice) => Promise<unknown>;
  recordLiveRelease: ReleaseJobDeps['recordLiveRelease'];
}

/** Whether Bullpen's own Workbench project is active (BENCH-124: a paused or archived project is not deployed). */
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
  // BULLPEN-163 (review): every self-deploy Keg lists, of any age, so an old one still in flight blocks a new release.
  const selfDeploys: ReleaseKeg['selfDeploys'] = async () => options.kegMinter.listSelfDeploys(EVERY_SELF_DEPLOY_SINCE, await minterToken());
  return {
    selfDeploys,
    // Keg's own base, as run.ts reads it; when releases are unreadable, the newest succeeded self-deploy.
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
  };
}

/** The release job, or undefined when Bullpen is not one of its own managed Keg projects. */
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
    projectName: project.name,
    supervisor: options.supervisor,
    keg: createReleaseKeg(options),
    workbench: options.workbench,
    recordLiveRelease: options.recordLiveRelease,
    workbenchProject: project.workbenchProject,
    autonomyAllowed: options.autonomyAllowed,
    isTrustedAnchor: async (ticket) => ticket.projectId === project.workbenchProject && (await options.isTrustedAnchor(ticket)),
    commitsSince: (bundle, base) => mainCommitsSince(options.trustedGit, bundle.dir, base),
    run: (input, signal) =>
      runReleaseSelfDeploy(realFsOps, {
        ...input,
        dataDir: config.dataDir,
        user: config.coordUser,
        signal,
      }),
    readRecord: readSelfDeployRecord,
    removeWorkspace: (releaseId) => removeWorkspace(config.dataDir, releaseId, config.coordUser),
    removeBundle: (bundle) => rmSync(bundle.dir, { recursive: true, force: true }),
    dataDir: config.dataDir,
    notify: options.notify,
  });
}

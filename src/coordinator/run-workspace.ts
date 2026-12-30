import { randomUUID } from 'node:crypto';
import { renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { gitIdentityOf, sandboxOf } from '../config.js';
import type { AppConfig, CoordUser, GitIdentity, ProjectConfig, Sandbox } from '../config.js';
import { errorMessage } from '../errors.js';
import type { FsOps } from '../fs-ops.js';
import type { KeyedLock } from './keyed-lock.js';
import { projectAreaOf, sharedAreaOf } from '../memory/areas.js';
import { prototypeCredentialHelper } from '../prototypes/git-env.js';
import { reviewerAuthFileContent } from '../selfdeploy/reviewer-env.js';
import { createCoordExec, removeTreeCommand } from './coord-exec.js';
import type { CoordExec } from './coord-exec.js';
import { GithubCredentialError } from './credential-pause.js';
import { createDepsExec, createDepsReadier } from './dep-cache.js';
import type { DepsOutcome, DepsReadier } from './dep-cache.js';
import { buildGitIdentityEnv, buildHardenedGitAuthEnv, buildRunEnv } from './env.js';
import type { ClaudeAuth, RunEnvInput } from './env.js';
import { copyCoordFile } from './guarded-push.js';
import type { SeedBundle, SeedInput } from './guarded-push.js';
import {
  COORD_DIR_MODE, GUARDED_REPOS_DIR_MODE, guardedReposDirFor, KEG_TOKEN_FILE_MODE, projectWorktreeDirIn, prototypeReposDirFor, REVIEWER_AUTH_FILE_MODE,
  ownRepoDirIn, repoDirFor, reposDirFor, reposDirOf, RUN_DIR_MODE, RUNS_DIR_MODE, savedWorkDirFor, seedBundleFor, setAsideDirFor, toolRepoDirFor, toolSeedBundleFor, toolWorktreeDirIn,
  WORK_ROOT_MODE, workRootFor,
} from './paths.js';
import type { RunPaths } from './paths.js';
import type { RunToken } from './run-token.js';
import { bundleUnpushedWork } from './slot-save.js';
import { addToolWorktree, prepareWorktreeFromBundle, pruneAndDeleteBranch, removeIgnoredPackages, removeToolWorktree, removeWorktree, saveCommitsOnly, saveUnpushedBranch, seedRepoFromBundle } from './worktree.js';
import type { GitRunner, SaveUnpushedOutcome } from './worktree.js';

const ROOT_DIR = '/';
export const DEFAULT_RUN_PATH = '/usr/local/bin:/usr/bin:/bin';

export interface RunnerSet {
  git: GitRunner;
  exec: CoordExec;
  user: CoordUser | undefined;
}

export interface WorkspaceContext {
  project: string;
  ticket: string;
  runId: string;
}

export interface WorkDirRemoval {
  project: string;
  ticketId: string;
  workDir: string;
  runId: string;
  slotUid: number | undefined;
  saveUnpushed: boolean;
  onSaved?: ((outcome: SaveUnpushedOutcome) => void) | undefined;
}

export interface RepoCredential {
  token: string;
  secret: string;
}

export interface WorkspaceRun {
  project: ProjectConfig;
  ticketId: string;
  agent: string;
  paths: RunPaths;
  kegToken: string;
  claudeAuth: ClaudeAuth;
  reviewerAuth: ClaudeAuth | undefined;
}

export interface NormalRun extends WorkspaceRun {
  runners: RunnerSet;
  repoCredential: RepoCredential;
  toolCredential: RepoCredential;
  runToken?: Pick<RunToken, 'credentialHelper' | 'binDir'> | undefined;
}

export interface GuardedRun extends WorkspaceRun {
  runners: { git: GitRunner; user: CoordUser };
  repoCredential: RepoCredential;
}

export interface RunWorkspaceDeps {
  config: Pick<AppConfig, 'dataDir' | 'gitIdentity' | 'kegCliRepo' | 'kegUrl' | 'workbenchUrl' | 'depCache' | 'coordUser' | 'depsUser'>;
  fs: FsOps;
  repoLocks: KeyedLock;
  trustedGit: GitRunner;
  seedMain: (input: SeedInput) => Promise<SeedBundle>;
  checkParentDir: () => string;
  runnersFor: (sandbox: Sandbox, slotUid?: number) => RunnerSet;
  isConfigured: (sandbox: Sandbox) => boolean;
  coordExec: CoordExec;
  depsReadier: DepsReadier | undefined;
  event: (kind: 'warn' | 'error', fields: { project: string; ticket: string; payload: Record<string, unknown> }) => void;
}

export interface RunWorkspace {
  clearEarlierWorkDir(context: WorkspaceContext, workDir: string): Promise<void>;
  prepare(run: NormalRun): Promise<Record<string, string>>;
  prepareGuarded(run: GuardedRun): Promise<Record<string, string>>;
  readyDependencies(project: ProjectConfig, paths: RunPaths, exec: CoordExec): Promise<{ outcome: DepsOutcome | 'off'; reason?: string }>;
  isRunWorkDir(project: string, workDir: string): boolean;
  removeWorktreeLogged(removal: WorkDirRemoval): Promise<boolean>;
  removeKeptPackages(context: WorkspaceContext, workDir: string, slotUid: number | undefined): Promise<void>;
  sealKeptWorkDir(context: WorkspaceContext, workDir: string): string | undefined;
  sealKeptDir(dir: string): void;
  removeRunDir(runDir: string, context: WorkspaceContext, execs: readonly CoordExec[]): Promise<void>;
  unlinkIfPresent(path: string, context: WorkspaceContext): void;
}

interface SeedRequest extends RepoCredential {
  repoUrl: string;
  target: string;
}

interface WorkDirCleanup extends WorkDirRemoval {
  onRefused?: (why: string) => Promise<void>;
}

interface RunSeed {
  source: string;
  target: string;
}

function reviewerCredentialOf(auth: ClaudeAuth): { key: string; value: string } {
  if (auth.kind === 'oauth') return { key: 'CLAUDE_CODE_OAUTH_TOKEN', value: auth.token };
  if (auth.kind === 'api_key') return { key: 'ANTHROPIC_API_KEY', value: auth.key };
  return { key: 'ANTHROPIC_AUTH_TOKEN', value: auth.token };
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function removeTreeOrThrow(exec: CoordExec, path: string): Promise<void> {
  const removed = await exec(removeTreeCommand(path), ROOT_DIR);
  if (removed.code !== 0) throw new Error(`could not remove ${JSON.stringify(path)}: ${removed.spawnError ?? removed.stderr.trim()}`);
}

function gitAccessOf({ project, repoCredential, runToken }: NormalRun): Pick<RunEnvInput, 'githubToken' | 'gitCredentialHelper'> {
  if (project.prototype !== undefined) return { githubToken: undefined, gitCredentialHelper: prototypeCredentialHelper(project.prototype) };
  if (runToken !== undefined) return { githubToken: undefined, gitCredentialHelper: runToken.credentialHelper };
  return { githubToken: repoCredential.token };
}

export function createRunWorkspace(deps: RunWorkspaceDeps): RunWorkspace {
  const { config, fs } = deps;
  const { coordUser, depsUser, dataDir } = config;
  const depsReadier = deps.depsReadier ?? (coordUser === undefined || depsUser === undefined ? undefined : createDepsReadier({
    dataDir,
    fs,
    depsUser,
    owner: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
    depsExec: createDepsExec(depsUser),
    bullpenExec: createCoordExec(undefined),
    runExec: deps.coordExec,
  }));

  function withRepoLock<T>(repoDir: string, operation: () => Promise<T>): Promise<T> {
    return deps.repoLocks.run(repoDir, operation);
  }

  async function seedOne(request: SeedRequest, checkParentDir: string): Promise<SeedBundle> {
    try {
      return await deps.seedMain({
        trustedGit: deps.trustedGit,
        checkParentDir,
        repoUrl: request.repoUrl,
        authEnv: buildHardenedGitAuthEnv(request.token, checkParentDir),
      });
    } catch (error) {
      throw new GithubCredentialError(request.secret, errorMessage(error), { cause: error });
    }
  }

  async function withSeeds(requests: SeedRequest[], use: (seeds: RunSeed[]) => void | Promise<void>): Promise<void> {
    const checkParentDir = deps.checkParentDir();
    const made: SeedBundle[] = [];
    try {
      for (const request of requests) made.push(await seedOne(request, checkParentDir));
      await use(made.map((seed, index) => ({ source: seed.bundlePath, target: requests[index]?.target ?? '' })));
    } finally {
      for (const seed of made) rmSync(seed.dir, { recursive: true, force: true });
    }
  }

  function writeReviewerAuthFile(path: string, auth: ClaudeAuth): void {
    fs.writeNewFile(path, reviewerAuthFileContent(reviewerCredentialOf(auth)), REVIEWER_AUTH_FILE_MODE);
    fs.chmod(path, REVIEWER_AUTH_FILE_MODE);
  }

  function prepareRunDir(run: WorkspaceRun, user: CoordUser | undefined, seeds: readonly RunSeed[]): void {
    const { paths, reviewerAuth } = run;
    fs.mkdir(dirname(paths.runDir), RUNS_DIR_MODE);
    fs.mkdirNew(paths.runDir, RUN_DIR_MODE);
    fs.chmod(paths.runDir, RUN_DIR_MODE);
    fs.writeNewFile(paths.kegTokenFile, run.kegToken, KEG_TOKEN_FILE_MODE);
    fs.chmod(paths.kegTokenFile, KEG_TOKEN_FILE_MODE);
    if (reviewerAuth !== undefined) writeReviewerAuthFile(paths.reviewerAuthFile, reviewerAuth);
    for (const seed of seeds) copyCoordFile(seed.source, seed.target);
    fs.mkdirNew(paths.homeDir, COORD_DIR_MODE);
    fs.chmod(paths.homeDir, COORD_DIR_MODE);
    if (paths.tmpDir !== undefined) {
      fs.mkdirNew(paths.tmpDir, COORD_DIR_MODE);
      fs.chmod(paths.tmpDir, COORD_DIR_MODE);
    }
    if (user === undefined) return;
    if (paths.tmpDir !== undefined) fs.chown(paths.tmpDir, user.uid, user.gid);
    for (const seed of seeds) fs.chown(seed.target, user.uid, user.gid);
    fs.chown(paths.kegTokenFile, user.uid, user.gid);
    if (reviewerAuth !== undefined) fs.chown(paths.reviewerAuthFile, user.uid, user.gid);
    fs.chown(paths.homeDir, user.uid, user.gid);
    fs.chown(paths.runDir, user.uid, user.gid);
  }

  function ensureReposDir(sandbox: Sandbox, user: CoordUser | undefined): void {
    const reposDir = reposDirOf(dataDir, sandbox);
    fs.mkdir(reposDir, COORD_DIR_MODE);
    if (user !== undefined) fs.chown(reposDir, user.uid, user.gid);
  }

  function ensureGuardedReposDir(user: CoordUser): void {
    const dir = guardedReposDirFor(dataDir);
    fs.mkdir(dir, GUARDED_REPOS_DIR_MODE);
    fs.chmod(dir, GUARDED_REPOS_DIR_MODE);
    fs.chown(dir, user.uid, user.gid);
  }

  function ensureWorkRoot(): void {
    const dir = workRootFor(dataDir);
    fs.mkdir(dir, WORK_ROOT_MODE);
    fs.chmod(dir, WORK_ROOT_MODE);
  }

  function prepareOwnWorkDir(workDir: string, clonesDir: string, user: CoordUser): void {
    ensureWorkRoot();
    for (const dir of [workDir, clonesDir]) {
      fs.mkdirNew(dir, COORD_DIR_MODE);
      fs.chmod(dir, COORD_DIR_MODE);
    }
    for (const dir of [clonesDir, workDir]) fs.chown(dir, user.uid, user.gid);
  }

  async function refreshReadCopy(project: ProjectConfig, seedPath: string, context: WorkspaceContext): Promise<void> {
    const { git, user } = deps.runnersFor('coord');
    if (user === undefined) throw new Error('a slot run needs the coordinator user');
    ensureReposDir('coord', user);
    ensureWorkRoot();
    const handDir = join(workRootFor(dataDir), `.seed-${randomUUID()}`);
    fs.mkdirNew(handDir, COORD_DIR_MODE);
    const handed = seedBundleFor(handDir);
    try {
      copyCoordFile(seedPath, handed);
      fs.chown(handed, user.uid, user.gid);
      fs.chown(handDir, user.uid, user.gid);
      const repoDir = repoDirFor(dataDir, project.name);
      const env = buildGitIdentityEnv(gitIdentityOf(project, config.gitIdentity));
      await withRepoLock(repoDir, () => seedRepoFromBundle(git, repoDir, handed, project.repo, env));
    } finally {
      unlinkIfPresent(handed, context);
      fs.rmdir(handDir);
    }
  }

  async function prepareToolWorktree(git: GitRunner, cacheDir: string, toolWorktreeDir: string, bundlePath: string, env: Record<string, string>): Promise<void> {
    await withRepoLock(cacheDir, async () => {
      await seedRepoFromBundle(git, cacheDir, bundlePath, config.kegCliRepo, env);
      await addToolWorktree(git, cacheDir, toolWorktreeDir, env);
    });
  }

  async function prepareProjectWorktree(git: GitRunner, run: WorkspaceRun, identity: GitIdentity): Promise<void> {
    const { repoDir, worktreeDir, runDir } = run.paths;
    await withRepoLock(repoDir, () => prepareWorktreeFromBundle(git, repoDir, worktreeDir, run.ticketId, seedBundleFor(runDir), run.project.repo, buildGitIdentityEnv(identity)));
  }

  function runEnv(run: WorkspaceRun, sandbox: Sandbox, gitIdentity: GitIdentity, gitAccess: Pick<RunEnvInput, 'githubToken' | 'gitCredentialHelper'>): Record<string, string> {
    const { paths, project } = run;
    return buildRunEnv({
      claudeAuth: run.claudeAuth,
      ...gitAccess,
      kegUrl: config.kegUrl,
      workbenchReadUrl: config.workbenchUrl,
      kegTokenFile: paths.kegTokenFile,
      selfDeployFile: paths.selfDeployFile,
      reviewerAuthFile: run.reviewerAuth === undefined ? undefined : paths.reviewerAuthFile,
      agent: run.agent,
      ticketId: run.ticketId,
      resultFile: paths.resultFile,
      gitIdentity,
      coordHome: paths.homeDir,
      worktreeDir: paths.worktreeDir,
      memoryProjectDir: projectAreaOf(dataDir, project.name, sandbox),
      memorySharedDir: sharedAreaOf(dataDir, sandbox),
      processEnv: process.env,
    });
  }

  async function prepare(run: NormalRun): Promise<Record<string, string>> {
    const { project, paths, runners, repoCredential, toolCredential } = run;
    const sandbox = sandboxOf(project);
    const { runDir, toolWorktreeDir, toolRepoDir, ownClonesDir, tmpDir } = paths;
    await withSeeds([
      { repoUrl: project.repo, ...repoCredential, target: seedBundleFor(runDir) },
      { repoUrl: config.kegCliRepo, ...toolCredential, target: toolSeedBundleFor(runDir) },
    ], async (seeds) => {
      const [projectSeed] = seeds;
      if (ownClonesDir !== undefined && projectSeed !== undefined) await refreshReadCopy(project, projectSeed.source, { project: project.name, ticket: run.ticketId, runId: basename(paths.runDir) });
      prepareRunDir(run, runners.user, seeds);
    });
    if (ownClonesDir === undefined) ensureReposDir(sandbox, runners.user);
    else if (runners.user === undefined) throw new Error('a slot run needs its slot user');
    else prepareOwnWorkDir(paths.workDir, ownClonesDir, runners.user);
    const projectIdentity = gitIdentityOf(project, config.gitIdentity);
    await prepareToolWorktree(runners.git, toolRepoDir, toolWorktreeDir, toolSeedBundleFor(runDir), buildGitIdentityEnv(config.gitIdentity));
    await prepareProjectWorktree(runners.git, run, projectIdentity);
    const env = runEnv(run, sandbox, projectIdentity, gitAccessOf(run));
    const withTools = run.runToken === undefined ? env : { ...env, PATH: `${run.runToken.binDir}:${env['PATH'] ?? DEFAULT_RUN_PATH}` };
    return tmpDir === undefined ? withTools : { ...withTools, TMPDIR: tmpDir };
  }

  async function prepareGuarded(run: GuardedRun): Promise<Record<string, string>> {
    const { project, paths, runners, repoCredential } = run;
    await withSeeds([{ repoUrl: project.repo, ...repoCredential, target: seedBundleFor(paths.runDir) }],
      (seeds) => prepareRunDir(run, runners.user, seeds));
    ensureGuardedReposDir(runners.user);
    const projectIdentity = gitIdentityOf(project, config.gitIdentity);
    await prepareProjectWorktree(runners.git, run, projectIdentity);
    return runEnv(run, 'guarded', projectIdentity, { githubToken: undefined });
  }

  async function readyDependencies(project: ProjectConfig, paths: RunPaths, exec: CoordExec): Promise<{ outcome: DepsOutcome | 'off'; reason?: string }> {
    if (!config.depCache || depsReadier === undefined || sandboxOf(project) !== 'coord') return { outcome: 'off' };
    return depsReadier({ project: project.name, worktreeDir: paths.worktreeDir, homeDir: paths.homeDir, runExec: exec });
  }

  function isRunWorkDir(project: string, workDir: string): boolean {
    const parent = dirname(workDir);
    const parents = [reposDirFor(dataDir), guardedReposDirFor(dataDir), prototypeReposDirFor(dataDir), workRootFor(dataDir)];
    return parents.includes(parent) && basename(workDir).startsWith(`${project}--`);
  }

  function isOwnWorkDir(workDir: string): boolean {
    return dirname(workDir) === workRootFor(dataDir);
  }

  function sandboxOfWorkDir(workDir: string): Sandbox {
    const parent = dirname(workDir);
    if (parent === guardedReposDirFor(dataDir)) return 'guarded';
    return parent === prototypeReposDirFor(dataDir) ? 'prototype' : 'coord';
  }

  function removeWorktreeLogged(removal: WorkDirRemoval): Promise<boolean> {
    return cleanWorkDir(removal);
  }

  async function cleanOwnWorkDir({ project, ticketId, workDir, runId, slotUid, saveUnpushed, onSaved }: WorkDirRemoval): Promise<boolean> {
    if (fs.kind(workDir) === 'missing') return false;
    if (slotUid === undefined) return true;
    const context = { project, ticket: ticketId, runId };
    const warn = (payload: Record<string, unknown>): void => deps.event('warn', { project, ticket: ticketId, payload: { runId, ...payload } });
    const { git, exec } = deps.runnersFor('coord', slotUid);
    if (saveUnpushed) {
      const repoDir = ownRepoDirIn(workDir, project);
      const saved = await bundleUnpushedWork({ git, fs, repoDir, workDir, worktreeDir: projectWorktreeDirIn(workDir, project), savedDir: savedWorkDirFor(dataDir), ticketId, runId });
      onSaved?.(saved);
      if (saved.kind === 'failed') {
        warn({ stage: 'unpushed_save', message: `kept work dir ${JSON.stringify(workDir)}: could not save its unpushed commits (${saved.message})` });
        return true;
      }
      if (saved.kind === 'saved') warn({ stage: 'unpushed_saved', branches: saved.branches, commits: saved.commits, uncommitted: saved.uncommitted, bundle: saved.bundle });
    }
    await removeEmptiedDir(workDir, 'work dir', context, [exec]);
    return fs.kind(workDir) !== 'missing';
  }

  function sealKeptDir(dir: string): void {
    if (fs.kind(dir) !== 'directory') return;
    fs.chmod(dir, COORD_DIR_MODE);
    fs.chown(dir, process.getuid?.() ?? 0, process.getgid?.() ?? 0);
  }

  function sealKeptWorkDir(context: WorkspaceContext, workDir: string): string | undefined {
    if (!isOwnWorkDir(workDir) || fs.kind(workDir) !== 'directory') return undefined;
    sealKeptDir(workDir);
    const keptAt = setAsideDirFor(workDir, context.runId);
    renameSync(workDir, keptAt);
    deps.event('warn', { project: context.project, ticket: context.ticket, payload: {
      runId: context.runId, stage: 'work_dir_set_aside', keptAt,
      message: `moved the work dir ${workDir} to ${keptAt}, readable by Bullpen only: its files were not removed`,
    } });
    return keptAt;
  }

  async function cleanWorkDir(cleanup: WorkDirCleanup): Promise<boolean> {
    const { project, ticketId, workDir, runId, saveUnpushed, onSaved, onRefused } = cleanup;
    const context = { project, ticket: ticketId };
    const warn = (payload: Record<string, unknown>): void => deps.event('warn', { ...context, payload: { runId, ...payload } });
    if (!isRunWorkDir(project, workDir)) {
      warn({ message: `refusing to clean up work dir outside repos: ${JSON.stringify(workDir)}` });
      return true;
    }
    if (isOwnWorkDir(workDir)) return cleanOwnWorkDir(cleanup);
    const sandbox = sandboxOfWorkDir(workDir);
    if (!deps.isConfigured(sandbox)) {
      warn({ message: `cannot clean up ${sandbox} work dir ${JSON.stringify(workDir)}: the ${sandbox} user is not configured` });
      return true;
    }
    const { git, exec } = deps.runnersFor(sandbox);
    const repoDir = join(dirname(workDir), project);
    const cacheDir = toolRepoDirFor(dataDir, sandbox);
    const removeTree = (path: string): Promise<void> => removeTreeOrThrow(exec, path);
    const step = async (name: string, action: () => Promise<void>): Promise<void> => {
      try {
        await action();
      } catch (error) {
        warn({ message: `${name} failed: ${errorMessage(error)}` });
      }
    };
    if (saveUnpushed) {
      const saved = await withRepoLock(repoDir, () => saveUnpushedBranch(git, repoDir, ticketId, runId, projectWorktreeDirIn(workDir, project)));
      onSaved?.(saved);
      if (saved.kind === 'failed' && saved.refused === true && onRefused !== undefined) {
        await onRefused(saved.message);
        return true;
      }
      if (saved.kind === 'failed') {
        warn({ stage: 'unpushed_save', message: `kept work dir ${JSON.stringify(workDir)}: could not save its unpushed commits (${saved.message})` });
        return true;
      }
      if (saved.kind === 'saved') warn({ stage: 'unpushed_saved', branches: saved.branches, commits: saved.commits, uncommitted: saved.uncommitted });
    }
    await step('worktree removal', () => withRepoLock(repoDir, () => removeWorktree(git, repoDir, projectWorktreeDirIn(workDir, project), ticketId, removeTree)));
    if (sandbox !== 'guarded') await step('jonas-config worktree removal', async () => {
      const failures = await withRepoLock(cacheDir, () => removeToolWorktree(git, cacheDir, toolWorktreeDirIn(workDir)));
      for (const failure of failures) warn({ message: `jonas-config worktree removal: ${failure}` });
    });
    await step('work dir removal', () => removeTree(workDir));
    await step('worktree prune', () => withRepoLock(repoDir, () => pruneAndDeleteBranch(git, repoDir, ticketId)));
    return false;
  }

  async function removeKeptPackages(context: WorkspaceContext, workDir: string, slotUid: number | undefined): Promise<void> {
    if (!isRunWorkDir(context.project, workDir)) return;
    const { git, exec } = deps.runnersFor(sandboxOfWorkDir(workDir), slotUid);
    try {
      await removeIgnoredPackages(git, projectWorktreeDirIn(workDir, context.project), (path) => removeTreeOrThrow(exec, path));
    } catch (error) {
      deps.event('warn', { project: context.project, ticket: context.ticket, payload: { runId: context.runId, message: `package removal failed: ${errorMessage(error)}` } });
    }
  }

  async function runOrThrow(exec: CoordExec, args: string[], what: string): Promise<void> {
    const result = await exec(args, ROOT_DIR);
    if (result.code !== 0) throw new Error(`could not ${what}: ${result.spawnError ?? result.stderr.trim()}`);
  }

  async function setWorkDirAside(context: WorkspaceContext, workDir: string, why: string): Promise<void> {
    const { project, ticket, runId } = context;
    const { git, exec } = deps.runnersFor(sandboxOfWorkDir(workDir));
    const repoDir = join(dirname(workDir), project);
    const saved = await withRepoLock(repoDir, () => saveCommitsOnly(git, repoDir, ticket, runId, projectWorktreeDirIn(workDir, project)));
    if ('kind' in saved) throw new Error(`could not save the commits in the work dir ${workDir} of an earlier run: ${saved.message}`);
    const keptAt = setAsideDirFor(workDir, runId);
    await runOrThrow(exec, ['mv', '--', workDir, keptAt], `move the work dir ${workDir} of an earlier run aside`);
    deps.event('warn', { project, ticket, payload: {
      runId, stage: 'work_dir_set_aside', keptAt, head: saved.head, branches: saved.branches,
      message: `moved the work dir ${workDir} of an earlier run to ${keptAt}, so this run can start: its uncommitted files could not be saved on a branch (${why})`,
    } });
    await runOrThrow(exec, ['rm', '-f', '--', join(projectWorktreeDirIn(keptAt, project), '.git')], `detach the kept folder ${keptAt} from git`);
  }

  async function clearEarlierWorkDir(context: WorkspaceContext, workDir: string): Promise<void> {
    if (fs.kind(workDir) === 'missing') return;
    if (isOwnWorkDir(workDir)) {
      sealKeptWorkDir(context, workDir);
      return;
    }
    await cleanWorkDir({ project: context.project, ticketId: context.ticket, workDir, runId: context.runId, slotUid: undefined, saveUnpushed: true, onRefused: (why) => setWorkDirAside(context, workDir, why) });
    if (fs.kind(workDir) !== 'missing') {
      throw new Error(`the work dir ${workDir} of an earlier run is still there (its unpushed work could not be saved, or its removal failed); save or remove it, then move the ticket back to Ready`);
    }
  }

  function contextError(context: WorkspaceContext, message: string): void {
    deps.event('error', { project: context.project, ticket: context.ticket, payload: { runId: context.runId, message } });
  }

  async function removeEmptiedDir(dir: string, what: string, context: WorkspaceContext, execs: readonly CoordExec[]): Promise<void> {
    for (const exec of execs) await exec(removeTreeCommand(dir), ROOT_DIR);
    try {
      fs.rmdir(dir);
    } catch (error) {
      if (isMissing(error)) return;
      contextError(context, `could not remove ${what} ${dir}: ${errorMessage(error)}`);
    }
  }

  function removeRunDir(runDir: string, context: WorkspaceContext, execs: readonly CoordExec[]): Promise<void> {
    return removeEmptiedDir(runDir, 'run dir', context, execs);
  }

  function unlinkIfPresent(path: string, context: WorkspaceContext): void {
    try {
      fs.unlink(path);
    } catch (error) {
      if (isMissing(error)) return;
      contextError(context, `could not unlink ${path}: ${errorMessage(error)}`);
    }
  }

  return { clearEarlierWorkDir, removeKeptPackages, sealKeptDir, sealKeptWorkDir, prepare, prepareGuarded, readyDependencies, isRunWorkDir, removeWorktreeLogged, removeRunDir, unlinkIfPresent };
}

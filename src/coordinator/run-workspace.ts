import { rmSync } from 'node:fs';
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
  reposDirFor, reposDirOf, RUN_DIR_MODE, RUNS_DIR_MODE, seedBundleFor, setAsideDirFor, toolRepoDirFor, toolSeedBundleFor, toolWorktreeDirIn,
} from './paths.js';
import type { RunPaths } from './paths.js';
import { addToolWorktree, prepareWorktreeFromBundle, pruneAndDeleteBranch, removeIgnoredPackages, removeToolWorktree, removeWorktree, saveCommitsOnly, saveUnpushedBranch, seedRepoFromBundle } from './worktree.js';
import type { GitRunner, SaveUnpushedOutcome } from './worktree.js';

const ROOT_DIR = '/';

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
  runnersFor: (sandbox: Sandbox) => RunnerSet;
  isConfigured: (sandbox: Sandbox) => boolean;
  coordExec: CoordExec;
  depsReadier: DepsReadier | undefined;
  event: (kind: 'warn' | 'error', fields: { project: string; ticket: string; payload: Record<string, unknown> }) => void;
}

export interface RunWorkspace {
  clearEarlierWorkDir(context: WorkspaceContext, workDir: string): Promise<void>;
  prepare(run: NormalRun): Promise<Record<string, string>>;
  prepareGuarded(run: GuardedRun): Promise<Record<string, string>>;
  readyDependencies(project: ProjectConfig, paths: RunPaths): Promise<{ outcome: DepsOutcome | 'off'; reason?: string }>;
  isRunWorkDir(project: string, workDir: string): boolean;
  removeWorktreeLogged(project: string, ticketId: string, workDir: string, runId: string, saveUnpushed: boolean, onSaved?: (outcome: SaveUnpushedOutcome) => void): Promise<boolean>;
  removeKeptPackages(context: WorkspaceContext, workDir: string): Promise<void>;
  removeRunDir(runDir: string, context: WorkspaceContext, execs: readonly CoordExec[]): Promise<void>;
  unlinkIfPresent(path: string, context: WorkspaceContext): void;
}

interface SeedRequest extends RepoCredential {
  repoUrl: string;
  target: string;
}

interface WorkDirCleanup {
  project: string;
  ticketId: string;
  workDir: string;
  runId: string;
  saveUnpushed: boolean;
  onSaved?: ((outcome: SaveUnpushedOutcome) => void) | undefined;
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

  async function withSeeds(requests: SeedRequest[], use: (seeds: RunSeed[]) => void): Promise<void> {
    const checkParentDir = deps.checkParentDir();
    const made: SeedBundle[] = [];
    try {
      for (const request of requests) made.push(await seedOne(request, checkParentDir));
      use(made.map((seed, index) => ({ source: seed.bundlePath, target: requests[index]?.target ?? '' })));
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
    if (user === undefined) return;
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

  async function prepareToolWorktree(git: GitRunner, sandbox: Sandbox, toolWorktreeDir: string, bundlePath: string, env: Record<string, string>): Promise<void> {
    const cacheDir = toolRepoDirFor(dataDir, sandbox);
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
    const { runDir, toolWorktreeDir } = paths;
    await withSeeds([
      { repoUrl: project.repo, ...repoCredential, target: seedBundleFor(runDir) },
      { repoUrl: config.kegCliRepo, ...toolCredential, target: toolSeedBundleFor(runDir) },
    ], (seeds) => prepareRunDir(run, runners.user, seeds));
    ensureReposDir(sandbox, runners.user);
    const projectIdentity = gitIdentityOf(project, config.gitIdentity);
    await prepareToolWorktree(runners.git, sandbox, toolWorktreeDir, toolSeedBundleFor(runDir), buildGitIdentityEnv(config.gitIdentity));
    await prepareProjectWorktree(runners.git, run, projectIdentity);
    const gitAccess = project.prototype === undefined
      ? { githubToken: repoCredential.token }
      : { githubToken: undefined, gitCredentialHelper: prototypeCredentialHelper(project.prototype) };
    return runEnv(run, sandbox, projectIdentity, gitAccess);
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

  async function readyDependencies(project: ProjectConfig, paths: RunPaths): Promise<{ outcome: DepsOutcome | 'off'; reason?: string }> {
    if (!config.depCache || depsReadier === undefined || sandboxOf(project) !== 'coord') return { outcome: 'off' };
    return depsReadier({ project: project.name, worktreeDir: paths.worktreeDir, homeDir: paths.homeDir });
  }

  function isRunWorkDir(project: string, workDir: string): boolean {
    const parent = dirname(workDir);
    return (parent === reposDirFor(dataDir) || parent === guardedReposDirFor(dataDir) || parent === prototypeReposDirFor(dataDir)) && basename(workDir).startsWith(`${project}--`);
  }

  function sandboxOfWorkDir(workDir: string): Sandbox {
    const parent = dirname(workDir);
    if (parent === guardedReposDirFor(dataDir)) return 'guarded';
    return parent === prototypeReposDirFor(dataDir) ? 'prototype' : 'coord';
  }

  function removeWorktreeLogged(project: string, ticketId: string, workDir: string, runId: string, saveUnpushed: boolean, onSaved?: (outcome: SaveUnpushedOutcome) => void): Promise<boolean> {
    return cleanWorkDir({ project, ticketId, workDir, runId, saveUnpushed, onSaved });
  }

  async function cleanWorkDir({ project, ticketId, workDir, runId, saveUnpushed, onSaved, onRefused }: WorkDirCleanup): Promise<boolean> {
    const context = { project, ticket: ticketId };
    const warn = (payload: Record<string, unknown>): void => deps.event('warn', { ...context, payload: { runId, ...payload } });
    if (!isRunWorkDir(project, workDir)) {
      warn({ message: `refusing to clean up work dir outside repos: ${JSON.stringify(workDir)}` });
      return true;
    }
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

  async function removeKeptPackages(context: WorkspaceContext, workDir: string): Promise<void> {
    if (!isRunWorkDir(context.project, workDir)) return;
    const { git, exec } = deps.runnersFor(sandboxOfWorkDir(workDir));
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
    await cleanWorkDir({ project: context.project, ticketId: context.ticket, workDir, runId: context.runId, saveUnpushed: true, onRefused: (why) => setWorkDirAside(context, workDir, why) });
    if (fs.kind(workDir) !== 'missing') {
      throw new Error(`the work dir ${workDir} of an earlier run is still there (its unpushed work could not be saved, or its removal failed); save or remove it, then move the ticket back to Ready`);
    }
  }

  function contextError(context: WorkspaceContext, message: string): void {
    deps.event('error', { project: context.project, ticket: context.ticket, payload: { runId: context.runId, message } });
  }

  async function removeRunDir(runDir: string, context: WorkspaceContext, execs: readonly CoordExec[]): Promise<void> {
    for (const exec of execs) await exec(removeTreeCommand(runDir), ROOT_DIR);
    try {
      fs.rmdir(runDir);
    } catch (error) {
      if (isMissing(error)) return;
      contextError(context, `could not remove run dir ${runDir}: ${errorMessage(error)}`);
    }
  }

  function unlinkIfPresent(path: string, context: WorkspaceContext): void {
    try {
      fs.unlink(path);
    } catch (error) {
      if (isMissing(error)) return;
      contextError(context, `could not unlink ${path}: ${errorMessage(error)}`);
    }
  }

  return { clearEarlierWorkDir, removeKeptPackages, prepare, prepareGuarded, readyDependencies, isRunWorkDir, removeWorktreeLogged, removeRunDir, unlinkIfPresent };
}

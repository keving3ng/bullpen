import type { DatabaseSync } from 'node:sqlite';
import { createGitHubBranchReader } from '../../clients/github-branches.js';
import type { GitHubBranchReader } from '../../clients/github-branches.js';
import { repoSlugOf, slugText } from '../../clients/github-pulls.js';
import type { RepoSlug } from '../../clients/github-pulls.js';
import { prBranchFor } from '../../config.js';
import type { ProjectConfig } from '../../config.js';
import { errorMessage } from '../../errors.js';
import { defineTask } from '../task.js';
import type { CleanupItem, Found, HousekeepingContext, LeftoverWorkDir, SafetyRule } from '../task.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const QUIET_DAYS = 3;
const MAIN_BRANCH = 'main';

interface Repo {
  slug: RepoSlug;
  project: ProjectConfig;
  projectNames: string[];
  defaultBranch: string;
  github: GitHubBranchReader;
}

interface BranchItem extends CleanupItem {
  kind: 'branch';
  repo: Repo;
  branch: string;
  sha: string;
}

interface WorkCopyItem extends CleanupItem {
  kind: 'work_copy';
  repo: Repo;
  branch: string;
  leftover: LeftoverWorkDir;
}

type Item = BranchItem | WorkCopyItem;

function branchKeyPrefix(slug: RepoSlug, branch: string): string {
  return `branch ${slugText(slug)} ${branch} `;
}

function wasDeletedHere(db: DatabaseSync, slug: RepoSlug, branch: string): boolean {
  return db.prepare("SELECT 1 AS hit FROM events WHERE kind = 'housekeeping' AND json_extract(payload, '$.action') = 'removed' AND instr(json_extract(payload, '$.key'), ?) = 1 LIMIT 1")
    .get(branchKeyPrefix(slug, branch)) !== undefined;
}

async function isFullyMerged(item: BranchItem): Promise<boolean> {
  const { github, defaultBranch } = item.repo;
  if (await github.isContainedIn(defaultBranch, item.sha)) return true;
  return (await github.mergedPulls(item.branch, defaultBranch)).some((pull) => pull.headSha === item.sha);
}

async function hadMergedBranch(item: WorkCopyItem, db: DatabaseSync): Promise<boolean> {
  if (wasDeletedHere(db, item.repo.slug, item.branch)) return true;
  return (await item.repo.github.mergedPulls(item.branch, item.repo.defaultBranch)).length > 0;
}

function namesTicket(branch: string, ticket: string): boolean {
  const code = ticket.replace(/[^A-Za-z0-9]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${code}(?:$|[^a-z0-9])`, 'i').test(branch);
}

const RULES: readonly [SafetyRule<Item>, ...SafetyRule<Item>[]] = [
  { name: 'is the default branch', keeps: (item) => item.kind === 'branch' && (item.branch === item.repo.defaultBranch || item.branch === MAIN_BRANCH) },
  {
    name: 'is not fully merged',
    keeps: async (item, { db }) => !(item.kind === 'branch' ? await isFullyMerged(item) : await hadMergedBranch(item, db)),
  },
  { name: 'is protected', keeps: async (item) => item.kind === 'branch' && item.repo.github.isProtected(item.branch) },
  { name: 'has an open pull request', keeps: async (item) => item.repo.github.hasOpenPull(item.branch) },
  {
    name: `had activity in the last ${QUIET_DAYS} days`,
    keeps: async (item, { now }) => item.kind === 'branch' && now().getTime() - (await lastActivity(item)) < QUIET_DAYS * DAY_MS,
  },
  {
    name: 'is used by a running coordinator',
    keeps: async (item, { host }) => (await host.branchesInUse())
      .some((run) => item.repo.projectNames.includes(run.project) && (run.branch === item.branch || namesTicket(item.branch, run.ticket))),
  },
];

async function lastActivity(item: BranchItem): Promise<number> {
  const pushed = await item.repo.github.lastActivityAt(item.branch);
  const merges = await item.repo.github.mergedPulls(item.branch, item.repo.defaultBranch);
  return Math.max(pushed.getTime(), ...merges.map((pull) => pull.mergedAt.getTime()));
}

function projectsByRepo(projects: readonly ProjectConfig[]): Array<{ slug: RepoSlug; projects: [ProjectConfig, ...ProjectConfig[]] }> {
  const repos = new Map<string, { slug: RepoSlug; projects: [ProjectConfig, ...ProjectConfig[]] }>();
  for (const project of projects) {
    const slug = project.prototype === undefined && project.sideBranch !== true ? repoSlugOf(project.repo) : undefined;
    if (slug === undefined) continue;
    const key = slugText(slug).toLowerCase();
    const known = repos.get(key);
    if (known === undefined) repos.set(key, { slug, projects: [project] });
    else known.projects.push(project);
  }
  return [...repos.values()];
}

function branchItem(repo: Repo, branch: string, sha: string): BranchItem {
  return {
    kind: 'branch', repo, branch, sha,
    key: `${branchKeyPrefix(repo.slug, branch)}${sha}`,
    group: repo.project.name,
    label: branch,
    link: `https://github.com/${slugText(repo.slug)}/tree/${branch.split('/').map(encodeURIComponent).join('/')}`,
  };
}

function leftoversOf(repo: Repo, context: HousekeepingContext): LeftoverWorkDir[] {
  return context.host.leftoverWorkDirs().filter((leftover) => repo.projectNames.includes(leftover.project));
}

async function itemsOf(slug: RepoSlug, projects: [ProjectConfig, ...ProjectConfig[]], context: HousekeepingContext): Promise<Item[]> {
  const project = projects[0];
  const github = createGitHubBranchReader(context.fetch, slug, await context.githubToken(project));
  const { defaultBranch, archived } = await github.repo();
  if (archived) return [];
  const repo: Repo = { slug, project, projectNames: projects.map((each) => each.name), defaultBranch, github };
  const branches = await github.branches();
  const onGitHub = new Set(branches.map((branch) => branch.name));
  const copies = leftoversOf(repo, context).flatMap((leftover): WorkCopyItem[] => {
    const branch = prBranchFor(leftover.ticket);
    if (onGitHub.has(branch)) return [];
    return [{ kind: 'work_copy', repo, branch, leftover, key: `work_copy ${leftover.workDir}`, group: project.name, label: `local work copy of ${leftover.ticket}` }];
  });
  return [...branches.map((branch) => branchItem(repo, branch.name, branch.sha)), ...copies];
}

async function find(context: HousekeepingContext): Promise<Found<Item>> {
  const found: Found<Item> = { items: [], problems: [] };
  for (const { slug, projects } of projectsByRepo(context.projects())) {
    if (projects.some((project) => context.isHeld(project))) continue;
    try {
      found.items.push(...(await itemsOf(slug, projects, context)));
    } catch (error) {
      found.problems.push(`${projects[0].name}: could not list branches: ${errorMessage(error)}`);
    }
  }
  return found;
}

async function pruneCopies(copies: LeftoverWorkDir[], { host }: HousekeepingContext): Promise<string | undefined> {
  if (copies.length === 0) return undefined;
  const removed = await host.cleanupLeftoverWorkDirs(new Set(copies.map((copy) => copy.workDir)));
  const left = copies.filter((copy) => !removed.includes(copy.workDir));
  return left.length === 0 ? undefined : `kept the local work copy of ${left.map((copy) => copy.ticket).join(', ')}: it is in use or its unpushed work could not be saved`;
}

async function remove(item: Item, context: HousekeepingContext): Promise<string | undefined> {
  if (item.kind === 'work_copy') {
    const problem = await pruneCopies([item.leftover], context);
    if (problem !== undefined) throw new Error(problem);
    return undefined;
  }
  await context.host.deleteRemoteBranch(item.repo.project.name, item.branch, item.sha);
  try {
    return await pruneCopies(leftoversOf(item.repo, context).filter((leftover) => prBranchFor(leftover.ticket) === item.branch), context);
  } catch (error) {
    return `${item.key}: deleted, but its local work copy was not: ${errorMessage(error)}`;
  }
}

export const task = defineTask<Item>({
  name: 'merged-branches',
  title: 'merged branches',
  schedule: 'days mon 10:00',
  rules: RULES,
  find,
  remove,
});

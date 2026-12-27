import type { DatabaseSync } from 'node:sqlite';
import { repoSlugOf } from '../clients/github-pulls.js';
import type { RepoSlug } from '../clients/github-pulls.js';
import { readRepoReach } from '../clients/github-repos.js';
import type { RepoReach } from '../clients/github-repos.js';
import type { WorkbenchClient, WorkbenchProject } from '../clients/workbench.js';
import { ticketPrefixOf } from '../config.js';
import type { ProjectConfig } from '../config.js';
import { errorMessage } from '../errors.js';
import { isMemoryProjectName } from '../memory/areas.js';
import { PROTOTYPE_PREFIX, REPO_ORG } from '../prototypes/project.js';
import { appendEvent } from '../store/events.js';
import type { Redactor } from '../store/redact.js';

const GUARDED_SOURCE = 'guarded';
const BUILTIN_EXCLUDED_PROJECTS: readonly string[] = ['intake', 'workbench-intake', 'jem', 'jem-site', 'Vivisual-Diary/jem-site', 'stuj'];
const JONAS_CONFIG_WORKBENCH_ID = 'infra';
const JONAS_CONFIG_REPO = 'jonas-config';
const DEFAULT_BRANCH = 'main';
const GUARDED_REPO_OWNERS: ReadonlyMap<string, string> = new Map([
  ['bullpen', 'bullpen'],
  ['workbench', 'bench'],
  ['kegclaude', 'agentconfig'],
  ['open-volleyball-analysis', 'openvball'],
]);
const PROJECT_ID_PATTERN = /^[a-z][a-z0-9_]*$/;
const SSH_REPO_PATTERN = /^(?:ssh:\/\/)?git@github\.com[:/](.+)$/;
const ACTOR = 'project_sync';
const SYNC_STAGE = 'workbench_project';
const REACH_STAGE = 'github_reach';
const JONAS_STAGE = 'jonas_config_reach';

export interface WorkbenchProjectSyncDeps {
  db: DatabaseSync;
  redactor: Redactor;
  workbench: Pick<WorkbenchClient, 'listProjects'>;
  token: () => Promise<string>;
  fetch: typeof fetch;
  projects: ProjectConfig[];
  excluded: readonly string[];
  isProtected: (project: ProjectConfig) => boolean;
  prepareProject: (project: ProjectConfig) => void;
}

interface Listed {
  project: WorkbenchProject;
  slug: RepoSlug | undefined;
}

function githubSlug(repoUrl: string | undefined): RepoSlug | undefined {
  if (repoUrl === undefined) return undefined;
  const ssh = SSH_REPO_PATTERN.exec(repoUrl);
  return repoSlugOf(ssh === null ? repoUrl : `https://github.com/${ssh[1]}`);
}

function slugKey(slug: RepoSlug): string {
  return `${slug.owner}/${slug.repo}`.toLowerCase();
}

function note(deps: WorkbenchProjectSyncDeps, stage: string, source: string, text: string): void {
  const last = deps.db
    .prepare("SELECT json_extract(payload, '$.note') AS note FROM events WHERE kind = 'warn' AND actor = ? AND json_extract(payload, '$.stage') = ? AND json_extract(payload, '$.source') = ? ORDER BY id DESC LIMIT 1")
    .get(ACTOR, stage, source);
  if (last?.['note'] === deps.redactor.redact(text)) return;
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'warn', payload: { stage, source, note: text } });
}

async function readAllReach(deps: WorkbenchProjectSyncDeps, listed: readonly Listed[]): Promise<Map<string, RepoReach>> {
  const slugs = new Map(listed.flatMap(({ slug }) => (slug === undefined ? [] : [[slugKey(slug), slug] as const])));
  if (slugs.size === 0) return new Map();
  const token = await deps.token();
  const found = new Map<string, RepoReach>();
  await Promise.all([...slugs].map(async ([key, slug]) => {
    try {
      found.set(key, await readRepoReach(deps.fetch, slug, token));
    } catch (error) {
      note(deps, SYNC_STAGE, key, `could not check push access of ${key}: ${errorMessage(error)}`);
    }
  }));
  return found;
}

function normalised(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._/-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
}

function projectName(project: WorkbenchProject): string {
  const slug = normalised(project.name.replaceAll('/', '-'));
  return isMemoryProjectName(slug) ? slug : project.id;
}

function repoNames(slug: RepoSlug | undefined): string[] {
  return slug === undefined ? [] : [normalised(slug.repo), normalised(`${slug.owner}/${slug.repo}`)];
}

function namesOf({ project, slug }: Listed): string[] {
  return [normalised(project.id), normalised(project.name), projectName(project), ...repoNames(slug)];
}

function isJonasConfig(entry: Listed): boolean {
  return entry.project.id === JONAS_CONFIG_WORKBENCH_ID || namesOf(entry).includes(JONAS_CONFIG_REPO);
}

function reportReach(deps: WorkbenchProjectSyncDeps, listed: readonly Listed[], reach: ReadonlyMap<string, RepoReach>): void {
  const keys = [...new Set(listed.flatMap(({ slug }) => (slug === undefined ? [] : [slugKey(slug)])))].sort();
  if (keys.length === 0 || keys.some((key) => !reach.has(key))) return;
  const named = (push: boolean): string => keys.filter((key) => reach.get(key)?.push === push).join(', ') || 'none';
  note(deps, REACH_STAGE, 'default_token', `the default GitHub token can push to: ${named(true)}. It cannot push to: ${named(false)}.`);
  const pushable = listed.flatMap((entry) => {
    const found = entry.slug === undefined ? undefined : reach.get(slugKey(entry.slug));
    const isJonas = isJonasConfig(entry) || found?.fullName?.endsWith(`/${JONAS_CONFIG_REPO}`) === true;
    return entry.slug !== undefined && found?.push === true && isJonas ? [slugKey(entry.slug)] : [];
  });
  for (const key of pushable) note(deps, JONAS_STAGE, key, `warning: the default GitHub token can push to ${key} (jonas-config). Bullpen never adds it; take that access away from the token.`);
}

function isPrototype(names: readonly string[]): boolean {
  return names.some((name) => name.startsWith(PROTOTYPE_PREFIX) || name.startsWith(`${REPO_ORG}/`));
}

function isListedOut(deps: WorkbenchProjectSyncDeps, names: readonly string[]): boolean {
  const out = new Set([...BUILTIN_EXCLUDED_PROJECTS, ...deps.excluded].map(normalised));
  return names.some((name) => out.has(name)) || names.includes(JONAS_CONFIG_REPO) || isPrototype(names);
}

function isExcluded(deps: WorkbenchProjectSyncDeps, entry: Listed): boolean {
  return entry.project.status !== 'active' || isJonasConfig(entry) || isListedOut(deps, namesOf(entry));
}

function isManaged(deps: WorkbenchProjectSyncDeps, id: string): boolean {
  return deps.projects.some((existing) => existing.workbenchProject.toLowerCase() === id.toLowerCase());
}

function collision(deps: WorkbenchProjectSyncDeps, candidate: ProjectConfig, slug: RepoSlug): string | undefined {
  const prefix = ticketPrefixOf(candidate);
  for (const existing of deps.projects) {
    if (existing.name.toLowerCase() === candidate.name) return `its name ${candidate.name} is already taken`;
    if (ticketPrefixOf(existing) === prefix) return `its ticket prefix ${prefix} is already taken by ${existing.name}`;
    const taken = githubSlug(existing.repo);
    if (taken !== undefined && slugKey(taken) === slugKey(slug)) return `its repo already belongs to ${existing.name}`;
  }
  return undefined;
}

function reposOf({ slug }: Listed, reach: ReadonlyMap<string, RepoReach>): string[] {
  if (slug === undefined) return [];
  const answered = reach.get(slugKey(slug))?.fullName;
  return answered === undefined ? [slugKey(slug)] : [slugKey(slug), answered];
}

function repoClaimRefusal(entry: Listed, listed: readonly Listed[], reach: ReadonlyMap<string, RepoReach>): string | undefined {
  const { project, slug } = entry;
  if (slug === undefined) return undefined;
  const mine = reposOf(entry, reach);
  const owner = mine.map((repo) => GUARDED_REPO_OWNERS.get(repo.split('/')[1] ?? '')).find((id) => id !== undefined && id !== project.id);
  if (owner !== undefined) return `${slugKey(slug)} is the repository of the guarded project ${owner}`;
  const others = listed.filter((other) => other.project.id !== project.id && reposOf(other, reach).some((repo) => mine.includes(repo)));
  return others.length === 0 ? undefined : `${slugKey(slug)} is also claimed by ${others.map((other) => other.project.id).join(', ')}`;
}

type Decision = { project: ProjectConfig } | { skip: string };

function decide(deps: WorkbenchProjectSyncDeps, entry: Listed, listed: readonly Listed[], reaches: ReadonlyMap<string, RepoReach>): Decision | undefined {
  const { project, slug } = entry;
  if (!PROJECT_ID_PATTERN.test(project.id)) return { skip: 'its Workbench id cannot be a ticket prefix' };
  if (project.repoUrl === undefined) return { skip: 'it has no repo_url' };
  if (slug === undefined) return { skip: 'its repo_url is not a github.com repository' };
  const claimed = repoClaimRefusal(entry, listed, reaches);
  if (claimed !== undefined) return { skip: claimed };
  const reach = reaches.get(slugKey(slug));
  if (reach === undefined) return undefined;
  const [owner = '', repo = ''] = reach.fullName?.split('/') ?? [];
  if (reach.fullName !== undefined && isListedOut(deps, repoNames({ owner, repo }))) return { skip: `GitHub answers for ${slugKey(slug)} with the excluded repository ${reach.fullName}` };
  if (!reach.push) return { skip: `the default GitHub token cannot push to ${slugKey(slug)}` };
  if (reach.fullName !== slugKey(slug)) return { skip: `GitHub answers for ${slugKey(slug)} with another repository, ${reach.fullName ?? 'unnamed'}: fix its repo_url` };
  if (reach.defaultBranch !== DEFAULT_BRANCH) return { skip: `the default branch of ${slugKey(slug)} is not ${DEFAULT_BRANCH}` };
  const candidate: ProjectConfig = {
    name: projectName(project),
    kind: 'code',
    workbenchProject: project.id,
    repo: `https://github.com/${slug.owner}/${slug.repo}.git`,
    testCommand: [],
    deploy: { kind: 'none' },
  };
  if (deps.isProtected(candidate)) return { skip: 'it is a protected project, so it must be in the projects file' };
  const taken = collision(deps, candidate, slug);
  return taken === undefined ? { project: candidate } : { skip: taken };
}

function addListed(deps: WorkbenchProjectSyncDeps, entry: Listed, listed: readonly Listed[], reach: ReadonlyMap<string, RepoReach>): void {
  const decision = decide(deps, entry, listed, reach);
  if (decision === undefined) return;
  const { id } = entry.project;
  if ('skip' in decision) {
    note(deps, SYNC_STAGE, id, `Workbench project ${id} is not run by Bullpen: ${decision.skip}`);
    return;
  }
  try {
    deps.prepareProject(decision.project);
  } catch (error) {
    note(deps, SYNC_STAGE, id, `Workbench project ${id} is not run by Bullpen: its folders could not be prepared: ${errorMessage(error)}`);
    return;
  }
  deps.projects.push(decision.project);
  note(deps, SYNC_STAGE, id, `Workbench project ${id} is now run by Bullpen as ${decision.project.name}: merge only, no deploy`);
}

function addUnlessLeftOut(deps: WorkbenchProjectSyncDeps, entry: Listed, listed: readonly Listed[], reach: ReadonlyMap<string, RepoReach>): void {
  if (isManaged(deps, entry.project.id) || isExcluded(deps, entry)) return;
  addListed(deps, entry, listed, reach);
}

function isGuarded(deps: WorkbenchProjectSyncDeps, entry: Listed): boolean {
  const { project, slug } = entry;
  const owners = [...GUARDED_REPO_OWNERS.values()];
  const listedProject: ProjectConfig = { name: projectName(project), kind: 'code', workbenchProject: project.id, repo: project.repoUrl ?? '', testCommand: [], deploy: { kind: 'none' } };
  return isJonasConfig(entry) || isListedOut(deps, namesOf(entry)) || owners.includes(project.id) || GUARDED_REPO_OWNERS.has(slug?.repo.toLowerCase() ?? '') || deps.isProtected(listedProject);
}

function uncheckedGuarded(deps: WorkbenchProjectSyncDeps, listed: readonly Listed[], reach: ReadonlyMap<string, RepoReach>): string[] {
  return listed.filter((entry) => entry.slug !== undefined && !reach.has(slugKey(entry.slug)) && isGuarded(deps, entry)).map((entry) => entry.project.id);
}

function noteCleared(deps: WorkbenchProjectSyncDeps): void {
  const blockedBefore = deps.db
    .prepare("SELECT 1 AS hit FROM events WHERE kind = 'warn' AND actor = ? AND json_extract(payload, '$.stage') = ? AND json_extract(payload, '$.source') = ? LIMIT 1")
    .get(ACTOR, SYNC_STAGE, GUARDED_SOURCE);
  if (blockedBefore !== undefined) note(deps, SYNC_STAGE, GUARDED_SOURCE, 'the guarded repositories were checked again, so projects are added');
}

export async function syncWorkbenchProjects(deps: WorkbenchProjectSyncDeps): Promise<void> {
  try {
    const listed = [...(await deps.workbench.listProjects())]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((project) => ({ project, slug: githubSlug(project.repoUrl) }));
    const reach = await readAllReach(deps, listed);
    reportReach(deps, listed, reach);
    const unchecked = uncheckedGuarded(deps, listed, reach);
    if (unchecked.length > 0) {
      note(deps, SYNC_STAGE, GUARDED_SOURCE, `no project is added until the repository of ${unchecked.join(', ')} can be checked`);
      return;
    }
    noteCleared(deps);
    for (const entry of listed) addUnlessLeftOut(deps, entry, listed, reach);
  } catch (error) {
    note(deps, SYNC_STAGE, 'sync', `the Workbench projects could not be synced, so the current list stays: ${errorMessage(error)}`);
  }
}

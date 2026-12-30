import { join, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CoordUser } from './config.js';
import {
  COORD_DIR_MODE, GUARDED_REPOS_DIR_MODE, guardedReposDirFor, prototypeReposDirFor, reposDirFor, RUNS_DIR_MODE, runsDirFor,
  SAVED_WORK_DIR_MODE, savedWorkDirFor, WORK_ROOT_MODE, workRootFor,
} from './coordinator/paths.js';
import type { FsOps, PathKind } from './fs-ops.js';
import {
  guardedProjectAreaFor, guardedProjectsMemoryDirFor, guardedSharedAreaFor,
  prototypeProjectAreaFor, prototypeProjectsMemoryDirFor, prototypeSharedAreaFor,
  COORD_AREA_MODE, SHARED_GROUP_AREA_MODE, isMemoryProjectName, LEON_AREA_MODE, leonAreaFor, MEMORY_ROOT_MODE, memoryDirFor, PROJECTS_DIR_MODE,
  projectAreaFor, projectsMemoryDirFor, sharedAreaFor,
} from './memory/areas.js';
import { appendEvent } from './store/events.js';
import type { Redactor } from './store/redact.js';
import { errorMessage } from './errors.js';

const APP_ACTOR = 'bullpen';
const ROOT_UID = 0;
const ROOT_GID = 0;
const ROOT: CoordUser = { uid: ROOT_UID, gid: ROOT_GID };
const DATA_DIR_MODE = 0o711;
const ROOT_ONLY_DIR_MODE = 0o700;
const DB_FILE_MODE = 0o600;
const LEON_CONFIG_DIR_NAME = 'claude-leon';
const DB_FILE_NAMES = ['bullpen.db', 'bullpen.db-wal', 'bullpen.db-shm'];
export const RESTRICTIVE_UMASK = 0o077;

export interface LayoutProblem {
  path: string;
  message: string;
  critical: boolean;
}

type ExpectedKind = Extract<PathKind, 'directory' | 'file'>;

interface PathRule {
  path: string;
  kind: ExpectedKind;
  mode: number;
  owner: CoordUser | undefined;
  create: boolean;
  critical: boolean;
}

function memoryRules(dataDir: string, coordUser: CoordUser | undefined, projectNames: readonly string[], areaMode: number): PathRule[] {
  const rootOwner = coordUser === undefined ? undefined : ROOT;
  const rule = (path: string, mode: number, owner: CoordUser | undefined): PathRule => (
    { path, kind: 'directory', mode, owner, create: true, critical: false }
  );
  const rules = [
    rule(memoryDirFor(dataDir), MEMORY_ROOT_MODE, rootOwner),
    rule(leonAreaFor(dataDir), LEON_AREA_MODE, rootOwner),
    rule(projectsMemoryDirFor(dataDir), PROJECTS_DIR_MODE, rootOwner),
  ];
  for (const project of projectNames.filter(isMemoryProjectName)) {
    rules.push(rule(projectAreaFor(dataDir, project), areaMode, coordUser));
  }
  rules.push(rule(sharedAreaFor(dataDir), areaMode, coordUser));
  return rules;
}

export type DedicatedLayout = GuardedLayout;

export interface GuardedLayout {
  user: CoordUser | undefined;
  projectNames: readonly string[];
}

function guardedRules(dataDir: string, coordUser: CoordUser | undefined, guarded: GuardedLayout | undefined): PathRule[] {
  const user = guarded?.user;
  if (coordUser === undefined || user === undefined || guarded === undefined) return [];
  const rule = (path: string, mode: number, owner: CoordUser): PathRule => ({ path, kind: 'directory', mode, owner, create: true, critical: false });
  const rules = [rule(guardedReposDirFor(dataDir), GUARDED_REPOS_DIR_MODE, user), rule(guardedProjectsMemoryDirFor(dataDir), PROJECTS_DIR_MODE, ROOT)];
  for (const project of guarded.projectNames.filter(isMemoryProjectName)) rules.push(rule(guardedProjectAreaFor(dataDir, project), COORD_AREA_MODE, user));
  rules.push(rule(guardedSharedAreaFor(dataDir), COORD_AREA_MODE, user));
  return rules;
}

function prototypeRules(dataDir: string, coordUser: CoordUser | undefined, prototype: DedicatedLayout | undefined): PathRule[] {
  const user = prototype?.user;
  if (coordUser === undefined || user === undefined || prototype === undefined) return [];
  const rule = (path: string, mode: number, owner: CoordUser): PathRule => ({ path, kind: 'directory', mode, owner, create: true, critical: false });
  const rules = [rule(prototypeReposDirFor(dataDir), GUARDED_REPOS_DIR_MODE, user), rule(prototypeProjectsMemoryDirFor(dataDir), PROJECTS_DIR_MODE, ROOT)];
  for (const project of prototype.projectNames.filter(isMemoryProjectName)) rules.push(rule(prototypeProjectAreaFor(dataDir, project), COORD_AREA_MODE, user));
  rules.push(rule(prototypeSharedAreaFor(dataDir), COORD_AREA_MODE, user));
  return rules;
}

function slotRules(dataDir: string): PathRule[] {
  return [
    { path: workRootFor(dataDir), kind: 'directory', mode: WORK_ROOT_MODE, owner: ROOT, create: true, critical: true },
    { path: savedWorkDirFor(dataDir), kind: 'directory', mode: SAVED_WORK_DIR_MODE, owner: ROOT, create: true, critical: true },
  ];
}

function layoutRules(dataDir: string, coordUser: CoordUser | undefined, projectNames: readonly string[], guarded: GuardedLayout | undefined, prototype: DedicatedLayout | undefined, isSlotted: boolean): PathRule[] {
  const isolated = coordUser !== undefined;
  const rootOwner = isolated ? ROOT : undefined;
  const rules: PathRule[] = [
    { path: dataDir, kind: 'directory', mode: DATA_DIR_MODE, owner: rootOwner, create: true, critical: true },
    { path: runsDirFor(dataDir), kind: 'directory', mode: RUNS_DIR_MODE, owner: rootOwner, create: true, critical: true },
    { path: reposDirFor(dataDir), kind: 'directory', mode: COORD_DIR_MODE, owner: coordUser, create: true, critical: false },
    {
      path: join(dataDir, LEON_CONFIG_DIR_NAME), kind: 'directory', mode: ROOT_ONLY_DIR_MODE, owner: rootOwner, create: false, critical: false,
    },
  ];
  for (const name of DB_FILE_NAMES) {
    rules.push({ path: join(dataDir, name), kind: 'file', mode: DB_FILE_MODE, owner: rootOwner, create: false, critical: true });
  }
  const guardedNames = new Set(guarded?.projectNames ?? []);
  const prototypeNames = new Set(prototype?.projectNames ?? []);
  if (isSlotted) rules.push(...slotRules(dataDir));
  const areaMode = isSlotted ? SHARED_GROUP_AREA_MODE : COORD_AREA_MODE;
  rules.push(...memoryRules(dataDir, coordUser, projectNames.filter((name) => !guardedNames.has(name) && !prototypeNames.has(name)), areaMode));
  rules.push(...guardedRules(dataDir, coordUser, guarded));
  rules.push(...prototypeRules(dataDir, coordUser, prototype));
  return rules;
}

function problemFor(rule: PathRule, reason: string): LayoutProblem {
  return { path: rule.path, message: `refused ${rule.path}: ${reason}; left untouched`, critical: rule.critical };
}

function applyRule(rule: PathRule, fs: FsOps): LayoutProblem | undefined {
  const found = fs.kind(rule.path);
  if (found === 'missing') {
    if (!rule.create) return undefined;
    fs.mkdir(rule.path, rule.mode);
  } else if (found !== rule.kind) {
    return problemFor(rule, `it is a ${found}, expected a ${rule.kind}`);
  }
  try {
    fs.chmod(rule.path, rule.mode);
    if (rule.owner !== undefined) fs.chown(rule.path, rule.owner.uid, rule.owner.gid);
    return undefined;
  } catch (error) {
    return problemFor(rule, errorMessage(error));
  }
}

function refusedParentOf(path: string, refused: readonly string[]): string | undefined {
  return refused.find((parent) => path.startsWith(parent + sep));
}

function unsafeProjectProblems(dataDir: string, projectNames: readonly string[]): LayoutProblem[] {
  return projectNames.filter((project) => !isMemoryProjectName(project)).map((project) => ({
    path: join(projectsMemoryDirFor(dataDir), project),
    message: `no memory area for project ${JSON.stringify(project)}: the name cannot name a directory`,
    critical: false,
  }));
}

export function prepareDataDirs(
  dataDir: string,
  coordUser: CoordUser | undefined,
  fs: FsOps,
  projectNames: readonly string[],
  guarded?: GuardedLayout,
  prototype?: DedicatedLayout,
  isSlotted = false,
): LayoutProblem[] {
  const problems: LayoutProblem[] = unsafeProjectProblems(dataDir, projectNames);
  const refused: string[] = [];
  for (const rule of layoutRules(dataDir, coordUser, projectNames, guarded, prototype, isSlotted)) {
    const parent = refusedParentOf(rule.path, refused);
    const problem = parent === undefined ? applyRule(rule, fs) : problemFor(rule, `its parent ${parent} was refused`);
    if (problem === undefined) continue;
    problems.push(problem);
    refused.push(rule.path);
  }
  return problems;
}

export function assertNoCriticalLayoutProblems(problems: LayoutProblem[]): void {
  const critical = problems.filter((problem) => problem.critical);
  if (critical.length === 0) return;
  throw new Error(`unsafe data layout: ${critical.map((problem) => problem.message).join('; ')}`);
}

export function logLayoutProblems(db: DatabaseSync, redactor: Redactor, problems: LayoutProblem[]): void {
  for (const problem of problems) {
    appendEvent(db, redactor, { actor: APP_ACTOR, kind: 'error', payload: { stage: 'data_layout', message: problem.message } });
  }
}

export type IsolationDecision = { ok: true; warning: string | undefined } | { ok: false; reason: string };

const ISOLATION_DISABLED_WARNING =
  'isolation_disabled: BULLPEN_COORD_UID/GID unset, coordinators run as the Bullpen user without isolation';

export function decideIsolationAtStartup(input: {
  getuid: () => number | undefined;
  coordUser: CoordUser | undefined;
  allowUnisolated: boolean;
}): IsolationDecision {
  if (input.coordUser !== undefined) return { ok: true, warning: undefined };
  if (input.getuid() === ROOT_UID && !input.allowUnisolated) {
    return { ok: false, reason: 'running as root without BULLPEN_COORD_UID/GID; set them (or BULLPEN_ALLOW_UNISOLATED=1)' };
  }
  return { ok: true, warning: ISOLATION_DISABLED_WARNING };
}

export function hardenProcess(proc: { umask(mask: number): unknown }): void {
  proc.umask(RESTRICTIVE_UMASK);
}

export function warnIfIsolationDisabled(db: DatabaseSync, redactor: Redactor, coordUser: CoordUser | undefined): void {
  if (coordUser !== undefined) return;
  appendEvent(db, redactor, {
    actor: APP_ACTOR,
    kind: 'isolation_disabled',
    payload: { message: 'BULLPEN_COORD_UID/GID unset: coordinators run as the Bullpen user, without isolation' },
  });
}

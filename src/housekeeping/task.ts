import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import { errorMessage } from '../errors.js';
import type { Redactor } from '../store/redact.js';

export interface LeftoverWorkDir {
  project: string;
  ticket: string;
  workDir: string;
}

export interface HousekeepingHost {
  branchesInUse(): Promise<Array<{ project: string; ticket: string; branch: string | undefined }>>;
  leftoverWorkDirs(): LeftoverWorkDir[];
  cleanupLeftoverWorkDirs(only: ReadonlySet<string>): Promise<string[]>;
  deleteRemoteBranch(project: string, branch: string, sha: string): Promise<void>;
}

export interface HousekeepingContext {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  fetch: typeof fetch;
  projects: () => readonly ProjectConfig[];
  githubToken: (project: ProjectConfig) => Promise<string>;
  isHeld: (project: ProjectConfig) => boolean;
  host: HousekeepingHost;
}

export interface CleanupItem {
  key: string;
  group: string;
  label: string;
  link?: string;
}

export interface SafetyRule<T extends CleanupItem> {
  name: string;
  keeps(item: T, context: HousekeepingContext): Promise<boolean> | boolean;
}

export interface Found<T> {
  items: T[];
  problems: string[];
}

export interface TaskSpec<T extends CleanupItem> {
  name: string;
  title: string;
  schedule: string;
  rules: readonly [SafetyRule<T>, ...SafetyRule<T>[]];
  find(context: HousekeepingContext): Promise<Found<T>>;
  remove(item: T, context: HousekeepingContext): Promise<string | undefined>;
}

export interface Removable extends CleanupItem {
  remove(): Promise<RemoveOutcome>;
}

export type RemoveOutcome =
  | { kind: 'removed'; problem: string | undefined }
  | { kind: 'kept'; rule: string }
  | { kind: 'failed'; problem: string };

export interface Plan {
  removable: Removable[];
  kept: Array<{ key: string; rule: string }>;
  problems: string[];
}

export interface HousekeepingTask {
  name: string;
  title: string;
  schedule: string;
  plan(context: HousekeepingContext): Promise<Plan>;
}

type Verdict = { kind: 'clear' } | { kind: 'kept'; rule: string } | { kind: 'failed'; problem: string };

async function checkRule<T extends CleanupItem>(rule: SafetyRule<T>, item: T, context: HousekeepingContext): Promise<Verdict> {
  try {
    return (await rule.keeps(item, context)) ? { kind: 'kept', rule: rule.name } : { kind: 'clear' };
  } catch (error) {
    return { kind: 'failed', problem: `${item.key}: could not check "${rule.name}": ${errorMessage(error)}` };
  }
}

async function judge<T extends CleanupItem>(spec: TaskSpec<T>, item: T, context: HousekeepingContext): Promise<Verdict> {
  for (const rule of spec.rules) {
    const verdict = await checkRule(rule, item, context);
    if (verdict.kind !== 'clear') return verdict;
  }
  return { kind: 'clear' };
}

async function removeChecked<T extends CleanupItem>(spec: TaskSpec<T>, item: T, context: HousekeepingContext): Promise<RemoveOutcome> {
  const verdict = await judge(spec, item, context);
  if (verdict.kind !== 'clear') return verdict;
  try {
    return { kind: 'removed', problem: await spec.remove(item, context) };
  } catch (error) {
    return { kind: 'failed', problem: `${item.key}: ${errorMessage(error)}` };
  }
}

export function defineTask<T extends CleanupItem>(spec: TaskSpec<T>): HousekeepingTask {
  return {
    name: spec.name,
    title: spec.title,
    schedule: spec.schedule,
    async plan(context) {
      const found = await spec.find(context);
      const plan: Plan = { removable: [], kept: [], problems: [...found.problems] };
      for (const item of found.items) {
        const verdict = await judge(spec, item, context);
        if (verdict.kind === 'kept') plan.kept.push({ key: item.key, rule: verdict.rule });
        else if (verdict.kind === 'failed') plan.problems.push(verdict.problem);
        else plan.removable.push({ ...item, remove: () => removeChecked(spec, item, context) });
      }
      return plan;
    },
  };
}

import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import { errorMessage } from '../errors.js';
import type { Redactor } from '../store/redact.js';

/**
 * BULLPEN-212: what a housekeeping task is. A task is one module in `src/housekeeping/tasks/` that exports
 * `task = defineTask({...})`; it is found by its file (load.ts), so adding one changes nothing else. A task only
 * finds candidates, names its safety rules and removes one item. The framework does the rest, the same for every task:
 * the dry run, Kevin's one approval, the schedule, and checking every rule both when listing and again right before
 * each removal.
 */

/** A leftover local work dir of an ended run (Supervisor.leftoverWorkDirs). */
export interface LeftoverWorkDir {
  project: string;
  ticket: string;
  workDir: string;
}

/** What Bullpen's supervisor offers a task. */
export interface HousekeepingHost {
  /** Runs working or waiting on a deploy now, each with the branch its worktree is on (undefined when unknown). */
  branchesInUse(): Promise<Array<{ project: string; ticket: string; branch: string | undefined }>>;
  leftoverWorkDirs(): LeftoverWorkDir[];
  /** Removes these leftover work dirs, saving unpushed work first; returns the ones removed. */
  cleanupLeftoverWorkDirs(only: ReadonlySet<string>): Promise<string[]>;
  /** Deletes the branch on GitHub only while it still points at `sha`. */
  deleteRemoteBranch(project: string, branch: string, sha: string): Promise<void>;
}

/** Everything a task may use. */
export interface HousekeepingContext {
  db: DatabaseSync;
  redactor: Redactor;
  now: () => Date;
  fetch: typeof fetch;
  /** Read at each use: prototypes come and go without a restart. */
  projects: () => readonly ProjectConfig[];
  /** The project's own GitHub token, for GitHub's read API. */
  githubToken: (project: ProjectConfig) => Promise<string>;
  host: HousekeepingHost;
}

export interface CleanupItem {
  /** Names exactly what is removed, its version included: Kevin's approval covers keys, never "whatever is there now". */
  key: string;
  /** The heading it is listed under for Kevin (a project). */
  group: string;
  /** How Kevin reads it. */
  label: string;
  /** Shown in place of a label that would be changed by the plain-words filter on Kevin's messages. */
  link?: string;
}

export interface SafetyRule<T extends CleanupItem> {
  /** Why an item is kept, as it is logged: "has an open pull request". */
  name: string;
  /** True keeps the item. A rule that throws keeps it too, and the error is reported. */
  keeps(item: T, context: HousekeepingContext): Promise<boolean> | boolean;
}

/** `problems`: what could not be read or finished, in words for the event log. */
export interface Found<T> {
  items: T[];
  problems: string[];
}

export interface TaskSpec<T extends CleanupItem> {
  /** Lower-case letters, digits and hyphens; its scheduler job is `housekeeping-<name>`. */
  name: string;
  /** What it removes, as Kevin reads it: "merged branches". */
  title: string;
  /** Scheduler grammar (src/scheduler/schedule.ts), local BULLPEN_TZ time. */
  schedule: string;
  /** Checked in order; the first that keeps an item decides. */
  rules: readonly [SafetyRule<T>, ...SafetyRule<T>[]];
  /** Every candidate, before any rule. Must change nothing. */
  find(context: HousekeepingContext): Promise<Found<T>>;
  /** Removes one item. Throws when it was not removed; returns a problem when it was, but something was left behind. */
  remove(item: T, context: HousekeepingContext): Promise<string | undefined>;
}

/** An item every rule let through when the plan was made. */
export interface Removable extends CleanupItem {
  /** Checks every rule again, then removes. */
  remove(): Promise<RemoveOutcome>;
}

export type RemoveOutcome =
  | { kind: 'removed'; problem: string | undefined }
  | { kind: 'kept'; rule: string }
  | { kind: 'failed'; problem: string };

/** The dry run: what would be removed, what each rule kept, and what could not be read. Making one changes nothing. */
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

import type { DatabaseSync } from 'node:sqlite';
import type { ProjectConfig } from '../config.js';
import type { RunSummary } from '../coordinator/supervisor.js';
import { findBuiltinJob, TRIAGE_JOB_NAME } from '../store/jobs.js';
import { lastShippedAt, readyCountsByProject, totalsSince, triageLastRunAt, triagePausedAt } from './snapshot-stats.js';
import {
  LABEL_PATTERN, MAX_AGENTS, MAX_LABEL_LENGTH, MAX_PROJECTS, PROJECT_KEY_PATTERN, SNAPSHOT_VERSION,
} from './snapshot-schema.js';
import type { AgentState, OfficeSnapshot, SnapshotAgent, SnapshotProject } from './snapshot-schema.js';

/**
 * Builds the public office snapshot from Bullpen's own records. Everything it emits is an enum, a count,
 * a timestamp, or a project key and label derived in code from an allowlisted project name
 * (BULLPEN_PUBLIC_PROJECTS). A coordinator on a project that is not allowlisted is shown with project null.
 */

export interface SnapshotBuildDeps {
  db: DatabaseSync;
  /** All configured projects; an allowlisted name that is not configured is ignored. */
  projects: ProjectConfig[];
  /** BULLPEN_PUBLIC_PROJECTS. */
  publicProjects: readonly string[];
  now: () => Date;
  /** Coordinators running now, in start order. */
  activeRuns: () => RunSummary[];
  /** True while a Leon turn is open. */
  leonBusy: () => boolean;
  /** True while a triage pass is running. */
  triageBusy: () => boolean;
}

const TRIAGE_KIND = 'triage';
/** Leon and Tess take two of the agent slots. */
const MAX_COORDINATORS = MAX_AGENTS - 2;
const KEY_SEPARATORS = /[^a-z0-9-]+/g;
const EDGE_HYPHENS = /^-+|-+$/g;
const LABEL_WORD_SEPARATORS = /[^A-Za-z0-9.]+/;

/** A project name as a schema key: lowercase, other characters become hyphens. Undefined when no valid key results. */
export function projectKeyOf(name: string): string | undefined {
  const key = name.toLowerCase().replace(KEY_SEPARATORS, '-').replace(EDGE_HYPHENS, '');
  return PROJECT_KEY_PATTERN.test(key) ? key : undefined;
}

/** A title-case label from a project name, restricted to the schema's characters. Undefined when none results. */
export function projectLabelOf(name: string): string | undefined {
  const words = name.split(LABEL_WORD_SEPARATORS).filter((word) => word.length > 0);
  const label = words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ').slice(0, MAX_LABEL_LENGTH).trim();
  return LABEL_PATTERN.test(label) ? label : undefined;
}

function toIso(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  const time = Date.parse(value);
  return Number.isNaN(time) ? fallback : new Date(time).toISOString();
}

interface PublicProject {
  name: string;
  key: string;
  label: string;
}

/** The allowlisted, configured projects with a valid key and label, without duplicate keys, in config order. */
function publicProjectsOf(deps: SnapshotBuildDeps): PublicProject[] {
  const allowed = new Set(deps.publicProjects);
  const chosen: PublicProject[] = [];
  for (const project of deps.projects) {
    if (!allowed.has(project.name)) continue;
    const key = projectKeyOf(project.name);
    const label = projectLabelOf(project.name);
    if (key === undefined || label === undefined) continue;
    if (chosen.some((entry) => entry.key === key)) continue;
    chosen.push({ name: project.name, key, label });
  }
  return chosen.slice(0, MAX_PROJECTS);
}

function buildProjects(deps: SnapshotBuildDeps, listed: PublicProject[], running: RunSummary[]): SnapshotProject[] {
  const ready = readyCountsByProject(deps.db);
  return listed.map((project) => ({
    key: project.key,
    label: project.label,
    ready: ready.get(project.name) ?? 0,
    running: running.some((run) => run.project === project.name),
    last_shipped_at: toIsoOrNull(lastShippedAt(deps.db, project.name)),
  }));
}

function toIsoOrNull(value: string | undefined): string | null {
  return value === undefined ? null : toIso(value, new Date(0).toISOString());
}

function leonAgent(deps: SnapshotBuildDeps, generatedAt: string): SnapshotAgent {
  const state: AgentState = deps.leonBusy() ? 'working' : 'idle';
  return { id: 'leon', role: 'chief_of_staff', state, project: null, since: generatedAt };
}

function tessAgent(deps: SnapshotBuildDeps, generatedAt: string): SnapshotAgent {
  const job = findBuiltinJob(deps.db, TRIAGE_JOB_NAME, TRIAGE_KIND);
  if (job !== undefined && !job.active) {
    return { id: 'tess', role: 'triage', state: 'paused', project: null, since: toIso(triagePausedAt(deps.db), generatedAt) };
  }
  if (deps.triageBusy()) return { id: 'tess', role: 'triage', state: 'working', project: null, since: generatedAt };
  return { id: 'tess', role: 'triage', state: 'idle', project: null, since: toIso(triageLastRunAt(deps.db), generatedAt) };
}

function coordinatorAgents(running: RunSummary[], keyByProject: Map<string, string>, generatedAt: string): SnapshotAgent[] {
  const inStartOrder = [...running].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  return inStartOrder.slice(0, MAX_COORDINATORS).map((run, index) => ({
    id: `coord-${index + 1}`,
    role: 'coordinator',
    state: 'working',
    project: keyByProject.get(run.project) ?? null,
    since: toIso(run.startedAt, generatedAt),
  }));
}

export function buildOfficeSnapshot(deps: SnapshotBuildDeps): OfficeSnapshot {
  const now = deps.now();
  const generatedAt = now.toISOString();
  const running = deps.activeRuns();
  const listed = publicProjectsOf(deps);
  const keyByProject = new Map(listed.map((project) => [project.name, project.key]));
  return {
    version: SNAPSHOT_VERSION,
    generated_at: generatedAt,
    agents: [leonAgent(deps, generatedAt), tessAgent(deps, generatedAt), ...coordinatorAgents(running, keyByProject, generatedAt)],
    projects: buildProjects(deps, listed, running),
    totals: totalsSince(deps.db, now),
  };
}

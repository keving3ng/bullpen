import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchTaskDetail, WorkbenchTicket } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { errorMessage } from '../errors.js';
import { appendEvent } from '../store/events.js';
import { forgetInferredEdge, inferredEdgesOf, recordInferredEdge } from '../store/inferred-edges.js';
import type { InferredEdgeRow } from '../store/inferred-edges.js';
import type { Redactor } from '../store/redact.js';
import { isOrderable, mayInferOrdering } from './auto-dispatch.js';

/**
 * BULLPEN-318 (part 1 of BULLPEN-261): before P1-P3 work is dispatched, two tickets of one project that name the same
 * code file are ordered with an explicit Workbench dependency, so they do not edit the same code at once. The later
 * ticket (Ready, behind a running one or behind a more urgent or older Ready one) waits for the earlier one.
 *
 * - Evidence is the file paths a ticket names (title, description, acceptance). A test file and its source count as one
 *   module. Tickets that share no module are unrelated and keep running side by side.
 * - A scope too vague to judge (only bare file names or directories, or more than MAX_SCOPE_FILES files) gets no edge
 *   and is logged once per ticket version.
 * - An edge is added only when neither ticket already reaches the other through depends_on, so it never makes a cycle.
 * - Inferred edges are recorded in `inferred_edges` with a one-line reason and announced in a ticket comment; only those
 *   are ever removed, once the earlier ticket is done or cancelled. Any other depends_on entry is a real prerequisite and
 *   is never touched. An inferred edge someone removed by hand is not added again.
 */

const ACTOR = 'bullpen';
const EVENT = 'inferred_order';
/** More named files than this reads as a sweeping change: too vague to order against. */
export const MAX_SCOPE_FILES = 8;
/** The reason quotes one path from untrusted ticket text: at most this long. */
const MAX_PATH_CHARS = 120;
const FINISHED_STATUSES: readonly string[] = ['done', 'cancelled'];
const RUNNING_STATUSES: readonly string[] = ['in_progress', 'review'];
const READY_STATUS = 'ready';
/** P0 work is never held back for ordering, and never holds P1-P3 work back. */
const ORDERED_PRIORITIES: readonly number[] = [1, 2, 3];

/** A repo path with at least one directory and an extension (src/scheduler/heartbeat.ts). */
const PATH_RE = /(?<![\w./-])(?:\.\/)?((?:[\w.-]+\/)+[\w.-]*\w\.[A-Za-z]\w{0,5})(?![\w/*])/g;
/** A directory or glob (src/scheduler/, src/**\/*.ts): names a place, not a file. */
const PLACE_RE = /(?<![\w./-])((?:[\w.*-]+\/)+(?:[\w.-]*\*[\w.*-]*)?)(?![\w.])/g;
/** A file name with no directory (heartbeat.ts): several files may carry it. */
const BARE_RE = /(?<![\w./-])([a-z][\w-]*\.(?:ts|tsx|js|mjs|cjs|css|html|sql|json))(?![\w/])/g;

export type TicketScope =
  | { kind: 'none' }
  | { kind: 'ambiguous'; why: string }
  /** Module key (path without extension or .test/.spec) to the first path the ticket wrote for it. */
  | { kind: 'files'; modules: Map<string, string> };

function moduleKey(path: string): string {
  return path.replace(/\.[A-Za-z]\w{0,5}$/, '').replace(/\.(?:test|spec)$/, '');
}

/** The code a ticket names, from its text. */
export function ticketScope(ticket: Pick<WorkbenchTicket, 'title' | 'description' | 'acceptance'>): TicketScope {
  const text = `${ticket.title}\n${ticket.description}\n${ticket.acceptance}`;
  const modules = new Map<string, string>();
  for (const match of text.matchAll(PATH_RE)) {
    const path = match[1] ?? '';
    if (!path.includes('://') && !modules.has(moduleKey(path))) modules.set(moduleKey(path), path);
  }
  if (modules.size > MAX_SCOPE_FILES) return { kind: 'ambiguous', why: `names ${modules.size} files` };
  if (modules.size > 0) return { kind: 'files', modules };
  const vague = [...text.matchAll(PLACE_RE), ...text.matchAll(BARE_RE)].map((match) => match[1] ?? '').filter((place) => place !== '');
  if (vague.length > 0) return { kind: 'ambiguous', why: `names ${[...new Set(vague)].slice(0, 3).join(', ')} without a file path` };
  return { kind: 'none' };
}

/** The first module both scopes name, as the later ticket wrote it; undefined when they share none. */
function sharedPath(later: TicketScope, earlier: TicketScope): string | undefined {
  if (later.kind !== 'files' || earlier.kind !== 'files') return undefined;
  for (const [key, path] of later.modules) if (earlier.modules.has(key)) return path;
  return undefined;
}

export interface InferredEdge {
  /** The ticket that waits. */
  ticket: string;
  waitsOn: string;
  reason: string;
}

export interface OrderPlan {
  edges: InferredEdge[];
  ambiguous: Array<{ ticket: string; version: number; why: string }>;
}

function isRunning(task: WorkbenchTaskDetail): boolean {
  return RUNNING_STATUSES.includes(task.status) || task.claimActive;
}

/** True when `from` reaches `to` through depends_on (Workbench's plus the edges added so far). */
function reaches(graph: Map<string, Set<string>>, from: string, to: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (id === to) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(graph.get(id) ?? []));
  }
  return false;
}

/**
 * The edges to add among one project's active tasks (Workbench order: priority, then age). Running P1-P3 tickets come
 * first, then Ready ones in dispatch order; each Ready ticket waits for every earlier one naming the same code, unless
 * either already reaches the other (that would be redundant or a cycle) or `suppressed(ticket, waitsOn)` says so.
 */
export function planOrdering(tasks: readonly WorkbenchTaskDetail[], suppressed: (ticket: string, waitsOn: string) => boolean = () => false): OrderPlan {
  const graph = new Map(tasks.map((task) => [task.id, new Set(task.dependsOn)]));
  const ordered = tasks.filter((task) => ORDERED_PRIORITIES.includes(task.priority) && isOrderable(task) && (isRunning(task) || task.status === READY_STATUS));
  const sequence = [...ordered.filter(isRunning), ...ordered.filter((task) => !isRunning(task)).sort((a, b) => a.priority - b.priority)];
  const scopes = new Map(sequence.map((task) => [task.id, ticketScope(task)]));
  const plan: OrderPlan = { edges: [], ambiguous: [] };
  sequence.forEach((later, index) => {
    const scope = scopes.get(later.id) as TicketScope;
    if (scope.kind === 'ambiguous') plan.ambiguous.push({ ticket: later.id, version: later.version, why: scope.why });
    if (isRunning(later) || scope.kind !== 'files') return;
    for (const earlier of sequence.slice(0, index)) {
      const path = sharedPath(scope, scopes.get(earlier.id) as TicketScope);
      if (path === undefined || suppressed(later.id, earlier.id)) continue;
      if (reaches(graph, later.id, earlier.id) || reaches(graph, earlier.id, later.id)) continue;
      graph.get(later.id)?.add(earlier.id);
      plan.edges.push({ ticket: later.id, waitsOn: earlier.id, reason: `${later.id} waits for ${earlier.id}: both name ${path.slice(0, MAX_PATH_CHARS)}` });
    }
  });
  return plan;
}

export type OrderingWorkbench = Pick<WorkbenchClient, 'listTasks' | 'getTicket' | 'updateTicket' | 'comment'>;

export interface InferredOrderDeps {
  db: DatabaseSync;
  redactor: Redactor;
  projects: readonly ProjectConfig[];
  workbench: OrderingWorkbench;
  now: () => Date;
}

function log(deps: InferredOrderDeps, project: string, ticket: string, payload: Record<string, unknown>): void {
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: EVENT, project, ticket, payload: { ticket, ...payload } });
}

function logError(deps: InferredOrderDeps, project: string, ticket: string, error: unknown): void {
  appendEvent(deps.db, deps.redactor, { actor: ACTOR, kind: 'error', project, ticket, payload: { stage: 'inferred_order', ticket, message: errorMessage(error) } });
}

/** A comment is the edge's note on the ticket; the edge already stands, so a failed one is only logged. */
async function note(deps: InferredOrderDeps, project: string, ticket: string, body: string): Promise<void> {
  try {
    await deps.workbench.comment(ticket, body);
  } catch (error) {
    logError(deps, project, ticket, error);
  }
}

/**
 * Clears one edge whose earlier ticket is done or cancelled: the PATCH removes only that id from depends_on. Returns the
 * waiting ticket as it reads afterwards (so a second edge on it PATCHes the current list), or undefined when unchanged.
 */
async function clearIfFinished(deps: InferredOrderDeps, project: ProjectConfig, waiting: WorkbenchTaskDetail, edge: InferredEdgeRow): Promise<WorkbenchTaskDetail | undefined> {
  const status = (await deps.workbench.getTicket(edge.waitsOn)).status;
  if (!FINISHED_STATUSES.includes(status)) return undefined;
  let after = waiting;
  if (waiting.dependsOn.includes(edge.waitsOn)) {
    const dependsOn = waiting.dependsOn.filter((id) => id !== edge.waitsOn);
    const updated = await deps.workbench.updateTicket(waiting.id, waiting.version, { depends_on: dependsOn });
    after = { ...waiting, version: updated.version, dependsOn };
    await note(deps, project.name, waiting.id, `Bullpen: ${edge.waitsOn} is ${status}, so the inferred ordering (${edge.reason}) was removed.`);
  }
  forgetInferredEdge(deps.db, edge.ticket, edge.waitsOn);
  log(deps, project.name, edge.ticket, { result: 'cleared', waitsOn: edge.waitsOn, status });
  return after;
}

/** clearIfFinished, with a failure logged: the ticket is then taken as unchanged and the edge is tried next beat. */
async function clearSafely(deps: InferredOrderDeps, project: ProjectConfig, waiting: WorkbenchTaskDetail, edge: InferredEdgeRow): Promise<WorkbenchTaskDetail> {
  try {
    return (await clearIfFinished(deps, project, waiting, edge)) ?? waiting;
  } catch (error) {
    logError(deps, project.name, edge.ticket, error);
    return waiting;
  }
}

/**
 * Removes the inferred edges whose earlier ticket is done or cancelled (or whose waiting ticket left the board).
 * Returns the tasks as they read afterwards.
 */
async function clearFinished(deps: InferredOrderDeps, project: ProjectConfig, tasks: readonly WorkbenchTaskDetail[]): Promise<WorkbenchTaskDetail[]> {
  const active = new Map(tasks.map((task) => [task.id, task]));
  for (const edge of inferredEdgesOf(deps.db, project.name)) {
    const waiting = active.get(edge.ticket);
    if (waiting === undefined) forgetInferredEdge(deps.db, edge.ticket, edge.waitsOn);
    if (waiting === undefined || active.has(edge.waitsOn)) continue;
    active.set(waiting.id, await clearSafely(deps, project, waiting, edge));
  }
  return [...active.values()];
}

/** Returns the ticket's new version. */
async function addEdge(deps: InferredOrderDeps, project: ProjectConfig, task: WorkbenchTaskDetail, edge: InferredEdge): Promise<number> {
  // Workbench replaces the whole list, so the ticket's own dependencies are always kept.
  const updated = await deps.workbench.updateTicket(task.id, task.version, { depends_on: [...task.dependsOn, edge.waitsOn] });
  recordInferredEdge(deps.db, project.name, edge, deps.now());
  log(deps, project.name, edge.ticket, { result: 'added', waitsOn: edge.waitsOn, reason: edge.reason });
  await note(deps, project.name, task.id, `Bullpen: inferred ordering, not a real prerequisite: ${edge.reason}. It is removed when ${edge.waitsOn} is done or cancelled.`);
  return updated.version;
}

/** One project: clear finished edges, then add the new ones and log vague scopes. A failure is logged and skipped. */
async function orderProject(deps: InferredOrderDeps, project: ProjectConfig, loggedVague: Set<string>): Promise<void> {
  let listed: WorkbenchTaskDetail[];
  try {
    listed = await deps.workbench.listTasks(project.workbenchProject, 'active');
  } catch (error) {
    logError(deps, project.name, project.workbenchProject, error);
    return;
  }
  const tasks = await clearFinished(deps, project, listed);
  const known = new Set(inferredEdgesOf(deps.db, project.name).map((edge) => `${edge.ticket}>${edge.waitsOn}`));
  const byId = new Map(tasks.map((task) => [task.id, task]));
  // An inferred edge still recorded but gone from depends_on was removed by hand: it is not added again.
  const plan = planOrdering(tasks, (ticket, waitsOn) => known.has(`${ticket}>${waitsOn}`));
  for (const vague of plan.ambiguous) {
    const key = `${vague.ticket}@${vague.version}`;
    if (loggedVague.has(key)) continue;
    loggedVague.add(key);
    log(deps, project.name, vague.ticket, { result: 'ambiguous', why: vague.why });
  }
  for (const edge of plan.edges) {
    const task = byId.get(edge.ticket) as WorkbenchTaskDetail;
    if (!mayInferOrdering(task, deps.projects)) continue;
    try {
      const version = await addEdge(deps, project, task, edge);
      // A second edge on the same ticket must PATCH the list as it reads now.
      byId.set(task.id, { ...task, version, dependsOn: [...task.dependsOn, edge.waitsOn] });
    } catch (error) {
      logError(deps, project.name, edge.ticket, error);
    }
  }
}

/**
 * The heartbeat's ordering pass over the given projects (all managed ones when `only` is undefined), run before the
 * Ready queue is read so a ticket that now waits is not started this beat. Never rejects.
 */
export function createOrderingSweeper(deps: InferredOrderDeps): (only?: readonly string[]) => Promise<void> {
  const loggedVague = new Set<string>();
  return async (only) => {
    for (const project of deps.projects.filter((candidate) => only === undefined || only.includes(candidate.name))) {
      try {
        await orderProject(deps, project, loggedVague);
      } catch (error) {
        logError(deps, project.name, project.workbenchProject, error);
      }
    }
  };
}

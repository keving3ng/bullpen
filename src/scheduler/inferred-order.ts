import type { DatabaseSync } from 'node:sqlite';
import type { WorkbenchClient, WorkbenchTaskDetail, WorkbenchTicket } from '../clients/workbench.js';
import { ticketPrefixOf } from '../config.js';
import type { ProjectConfig } from '../config.js';
import { errorMessage } from '../errors.js';
import { appendEvent } from '../store/events.js';
import { forgetInferredEdge, inferredEdgesOf, recordInferredEdge } from '../store/inferred-edges.js';
import type { InferredEdgeRow } from '../store/inferred-edges.js';
import type { Redactor } from '../store/redact.js';
import { plainPrerequisites } from '../triage/assumptions.js';
import { isOrderable, mayInferOrdering } from './auto-dispatch.js';

const ACTOR = 'bullpen';
const EVENT = 'inferred_order';
export const MAX_SCOPE_FILES = 8;
const MAX_PATH_CHARS = 120;
const FINISHED_STATUSES: readonly string[] = ['done', 'cancelled'];
const READY_STATUS = 'ready';
const EXPEDITED_PRIORITY = 0;
const ORDERED_PRIORITIES: readonly number[] = [1, 2, 3];

const PATH_RE = /(?<![\w./-])(?:\.\/)?((?:[\w.-]+\/)+[\w.-]*\w\.[A-Za-z]\w{0,5})(?![\w/*])/g;
const PLACE_RE = /(?<![\w./-])((?:[\w.*-]+\/)+(?:[\w.-]*\*[\w.*-]*)?)(?![\w.])/g;
const BARE_RE = /(?<![\w./-])([a-z][\w-]*\.(?:ts|tsx|js|mjs|cjs|css|html|sql|json))(?![\w/])/g;

export type TicketScope =
  | { kind: 'none' }
  | { kind: 'ambiguous'; why: string }
  | { kind: 'files'; modules: Map<string, string> };

function moduleKey(path: string): string {
  return path.replace(/\.[A-Za-z]\w{0,5}$/, '').replace(/\.(?:test|spec)$/, '');
}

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

function sharedPath(later: TicketScope, earlier: TicketScope): string | undefined {
  if (later.kind !== 'files' || earlier.kind !== 'files') return undefined;
  for (const [key, path] of later.modules) if (earlier.modules.has(key)) return path;
  return undefined;
}

export interface InferredEdge {
  ticket: string;
  waitsOn: string;
  reason: string;
}

export interface OrderPlan {
  edges: InferredEdge[];
  ambiguous: Array<{ ticket: string; version: number; why: string }>;
}

function isRunning(task: WorkbenchTaskDetail): boolean {
  return task.claimActive;
}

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

export function planOrdering(tasks: readonly WorkbenchTaskDetail[], suppressed: (ticket: string, waitsOn: string) => boolean = () => false): OrderPlan {
  const graph = new Map(tasks.map((task) => [task.id, new Set(task.dependsOn)]));
  const ordered = tasks.filter((task) => isOrderable(task) && (isRunning(task) || (ORDERED_PRIORITIES.includes(task.priority) && task.status === READY_STATUS)));
  const sequence = [...ordered.filter(isRunning), ...ordered.filter((task) => !isRunning(task)).sort((a, b) => a.priority - b.priority)];
  const scopes = new Map(sequence.map((task) => [task.id, ticketScope(task)]));
  const plan: OrderPlan = { edges: [], ambiguous: [] };
  sequence.forEach((later, index) => {
    const scope = scopes.get(later.id) as TicketScope;
    if (scope.kind === 'ambiguous') plan.ambiguous.push({ ticket: later.id, version: later.version, why: scope.why });
    if (isRunning(later) || scope.kind !== 'files') return;
    for (const earlier of sequence.slice(0, index).filter(isRunning)) {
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

async function note(deps: InferredOrderDeps, project: string, ticket: string, body: string): Promise<void> {
  try {
    await deps.workbench.comment(ticket, body);
  } catch (error) {
    logError(deps, project, ticket, error);
  }
}

async function removeEdge(deps: InferredOrderDeps, project: ProjectConfig, waiting: WorkbenchTaskDetail, edge: InferredEdgeRow, body: string): Promise<WorkbenchTaskDetail> {
  if (!waiting.dependsOn.includes(edge.waitsOn)) return waiting;
  const dependsOn = waiting.dependsOn.filter((id) => id !== edge.waitsOn);
  const updated = await deps.workbench.updateTicket(waiting.id, waiting.version, { depends_on: dependsOn });
  await note(deps, project.name, waiting.id, body);
  return { ...waiting, version: updated.version, dependsOn };
}

async function expedite(deps: InferredOrderDeps, project: ProjectConfig, waiting: WorkbenchTaskDetail, edge: InferredEdgeRow): Promise<WorkbenchTaskDetail> {
  const real = plainPrerequisites(waiting, [ticketPrefixOf(project)]).includes(edge.waitsOn);
  const after = real ? waiting : await removeEdge(deps, project, waiting, edge, `Bullpen: ${waiting.id} is P0, so the inferred ordering (${edge.reason}) was removed.`);
  forgetInferredEdge(deps.db, edge.ticket, edge.waitsOn);
  log(deps, project.name, edge.ticket, { result: real ? 'kept_as_prerequisite' : 'cleared', waitsOn: edge.waitsOn, why: 'p0' });
  return after;
}

async function clearIfIdle(deps: InferredOrderDeps, project: ProjectConfig, waiting: WorkbenchTaskDetail, edge: InferredEdgeRow, listed: WorkbenchTaskDetail | undefined): Promise<WorkbenchTaskDetail | undefined> {
  const status = listed?.status ?? (await deps.workbench.getTicket(edge.waitsOn)).status;
  const removedByHand = !waiting.dependsOn.includes(edge.waitsOn);
  if (!FINISHED_STATUSES.includes(status) && (listed === undefined || removedByHand)) return undefined;
  const why = FINISHED_STATUSES.includes(status) ? status : 'not being worked on';
  const after = await removeEdge(deps, project, waiting, edge, `Bullpen: ${edge.waitsOn} is ${why}, so the inferred ordering (${edge.reason}) was removed.`);
  forgetInferredEdge(deps.db, edge.ticket, edge.waitsOn);
  log(deps, project.name, edge.ticket, { result: 'cleared', waitsOn: edge.waitsOn, status });
  return after;
}

async function clearSafely(deps: InferredOrderDeps, project: ProjectConfig, waiting: WorkbenchTaskDetail, edge: InferredEdgeRow, listed: WorkbenchTaskDetail | undefined): Promise<WorkbenchTaskDetail> {
  try {
    if (waiting.priority === EXPEDITED_PRIORITY) return await expedite(deps, project, waiting, edge);
    return (await clearIfIdle(deps, project, waiting, edge, listed)) ?? waiting;
  } catch (error) {
    logError(deps, project.name, edge.ticket, error);
    return waiting;
  }
}

async function clearFinished(deps: InferredOrderDeps, project: ProjectConfig, tasks: readonly WorkbenchTaskDetail[]): Promise<WorkbenchTaskDetail[]> {
  const active = new Map(tasks.map((task) => [task.id, task]));
  for (const edge of inferredEdgesOf(deps.db, project.name)) {
    const waiting = active.get(edge.ticket);
    if (waiting === undefined) forgetInferredEdge(deps.db, edge.ticket, edge.waitsOn);
    const target = active.get(edge.waitsOn);
    if (waiting === undefined || (waiting.priority !== EXPEDITED_PRIORITY && target !== undefined && isRunning(target))) continue;
    active.set(waiting.id, await clearSafely(deps, project, waiting, edge, target));
  }
  return [...active.values()];
}

async function addEdge(deps: InferredOrderDeps, project: ProjectConfig, task: WorkbenchTaskDetail, edge: InferredEdge): Promise<number> {
  const updated = await deps.workbench.updateTicket(task.id, task.version, { depends_on: [...task.dependsOn, edge.waitsOn] });
  recordInferredEdge(deps.db, project.name, edge, deps.now());
  log(deps, project.name, edge.ticket, { result: 'added', waitsOn: edge.waitsOn, reason: edge.reason });
  await note(deps, project.name, task.id, `Bullpen: inferred ordering, not a real prerequisite: ${edge.reason}. It is removed when ${edge.waitsOn} is no longer being worked on.`);
  return updated.version;
}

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
      byId.set(task.id, { ...task, version, dependsOn: [...task.dependsOn, edge.waitsOn] });
    } catch (error) {
      logError(deps, project.name, edge.ticket, error);
    }
  }
}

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

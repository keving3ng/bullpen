/**
 * The office as data: a pure reducer from Bullpen's event log to who is in the room and what each one is doing.
 * Nothing here touches three.js or the DOM, so it runs under node --test. The animator reads `visibleMotion`.
 *
 * The motion table is spec §5.9. Rulings where the log has no literal event for a row:
 * - "deploy + health OK": a `deploy` (or a self-deploy park) seen for the run, then its `done`; a literal
 *   `health` with `ok: true` also counts, should one be logged later.
 * - "stuck": the literal `stuck` kind, or a `blocked` that is not a rollback or a self-deploy wait.
 * - "rollback": the literal `rollback` kind, or a `blocked` / `error` whose text says roll back.
 * - "finished, waiting": a `done` with no deploy, a `blocked` parked for a self-deploy, or a `run_end` whose
 *   status is `awaiting_deploy`.
 */
import type { WebEvent } from '../events.js';

export type Motion =
  | 'idle'
  | 'walk-to-pod'
  | 'typing'
  | 'celebrate'
  | 'stretch'
  | 'sleep'
  | 'head-scratch'
  | 'facepalm'
  | 'walk-to-phone'
  | 'coffee';

export type AgentRole = 'leon' | 'tess' | 'coordinator' | 'subagent';

export interface OfficeAgent {
  id: string;
  role: AgentRole;
  /** '' for Leon and Tess. */
  project: string;
  ticket: string;
  runId: string;
  motion: Motion;
  /** The ts of the event that set `motion`; transient motions expire against it. */
  since: string;
  /** For Leon's walk-to-pod: the project whose pod he walks to. */
  target: string;
  /** A coordinator whose run has not ended. */
  active: boolean;
  /** A deploy was seen for this coordinator's run. */
  deployed: boolean;
  startedAt: string;
  endedAt: string;
  outcome: string;
}

export interface OfficeState {
  /** Leon, Tess, then coordinators and subagents in the order they appeared. */
  agents: readonly OfficeAgent[];
  /** Projects in the order first seen; append-only, so pods never move. */
  projects: readonly string[];
  /** Ready tickets at the last heartbeat; undefined before one is seen. */
  queue: number | undefined;
  /** A usage pause is in force: the office dims and everyone is at the coffee machine. */
  paused: boolean;
  /** Numbers subagent ids so each figure keeps its identity. */
  nextSubagent: number;
}

export const LEON_ID = 'leon';
export const TESS_ID = 'tess';
const LEON_ACTOR = 'leon';
const TRIAGE_ACTOR = 'triage';
const AWAITING_DEPLOY_STATUS = 'awaiting_deploy';
const ROLLBACK_TEXT = /roll(ed|ing)?[\s-]?back/i;

/** Coordinator events that mean "at the desk, working". */
const WORKING_KINDS: ReadonlySet<string> = new Set(['tool_use', 'test', 'commit', 'push', 'usage', 'subagent_start']);
const TRIAGE_WORKING_KINDS: ReadonlySet<string> = new Set(['triage', 'triage_run', 'triage_skipped', 'triage_answer']);

/** Transient motions fade back to idle filler this long after their event. */
const MINUTE_MS = 60_000;
const MOTION_TTL_MS: Readonly<Partial<Record<Motion, number>>> = {
  'walk-to-pod': 1 * MINUTE_MS,
  celebrate: 10 * MINUTE_MS,
  stretch: 10 * MINUTE_MS,
  facepalm: 10 * MINUTE_MS,
};
/** Leon's and Tess's typing (a message, a triage pass) is brief; a coordinator types while its run is active. */
const DESK_TYPING_TTL_MS = 5 * MINUTE_MS;

function fixedAgent(id: string, role: AgentRole): OfficeAgent {
  return {
    id, role, project: '', ticket: '', runId: '', motion: 'idle', since: '', target: '',
    active: false, deployed: false, startedAt: '', endedAt: '', outcome: '',
  };
}

export function initialOfficeState(): OfficeState {
  return { agents: [fixedAgent(LEON_ID, 'leon'), fixedAgent(TESS_ID, 'tess')], projects: [], queue: undefined, paused: false, nextSubagent: 1 };
}

export function coordinatorId(project: string): string {
  return `coord:${project}`;
}

export function findAgent(state: OfficeState, id: string): OfficeAgent | undefined {
  return state.agents.find((agent) => agent.id === id);
}

export function subagentsOf(state: OfficeState, project: string): OfficeAgent[] {
  return state.agents.filter((agent) => agent.role === 'subagent' && agent.project === project);
}

// ---- small immutable updates ------------------------------------------------------------------------

function updateAgent(state: OfficeState, id: string, change: Partial<OfficeAgent>): OfficeState {
  if (findAgent(state, id) === undefined) return state;
  return { ...state, agents: state.agents.map((agent) => (agent.id === id ? { ...agent, ...change } : agent)) };
}

function setMotion(state: OfficeState, id: string, motion: Motion, event: WebEvent): OfficeState {
  return updateAgent(state, id, { motion, since: event.ts });
}

function withProject(state: OfficeState, project: string): OfficeState {
  if (project === '' || state.projects.includes(project)) return state;
  return { ...state, projects: [...state.projects, project] };
}

function textOf(payload: WebEvent['payload'], key: string): string {
  const value = payload[key];
  return typeof value === 'string' ? value : '';
}

function isRollback(event: WebEvent): boolean {
  return ROLLBACK_TEXT.test(textOf(event.payload, 'reason')) || ROLLBACK_TEXT.test(textOf(event.payload, 'message'));
}

// ---- coordinators and subagents ---------------------------------------------------------------------

/** A dispatch or run start puts a fresh coordinator in the project's pod (replacing the last run's). */
function startCoordinator(state: OfficeState, event: WebEvent): OfficeState {
  const id = coordinatorId(event.project);
  const runId = textOf(event.payload, 'runId');
  const existing = findAgent(state, id);
  if (existing !== undefined && existing.active && existing.ticket === event.ticket) {
    return updateAgent(state, id, { runId: runId === '' ? existing.runId : runId });
  }
  const coordinator: OfficeAgent = {
    ...fixedAgent(id, 'coordinator'),
    project: event.project, ticket: event.ticket, runId, since: event.ts, active: true, startedAt: event.ts,
  };
  const others = state.agents.filter((agent) => agent.id !== id && !(agent.role === 'subagent' && agent.project === event.project));
  return { ...state, agents: [...others, coordinator] };
}

function ensureCoordinator(state: OfficeState, event: WebEvent): OfficeState {
  if (findAgent(state, coordinatorId(event.project)) !== undefined) return state;
  return startCoordinator(state, event);
}

function addSubagent(state: OfficeState, event: WebEvent): OfficeState {
  const subagent: OfficeAgent = {
    ...fixedAgent(`sub:${event.project}:${state.nextSubagent}`, 'subagent'),
    project: event.project, ticket: event.ticket, motion: 'typing', since: event.ts, active: true, startedAt: event.ts,
  };
  return { ...state, agents: [...state.agents, subagent], nextSubagent: state.nextSubagent + 1 };
}

/** `subagent_stop` carries no id: the project's newest subagent leaves. A stop with none open changes nothing. */
function removeSubagent(state: OfficeState, project: string): OfficeState {
  const newest = subagentsOf(state, project).at(-1);
  if (newest === undefined) return state;
  return { ...state, agents: state.agents.filter((agent) => agent.id !== newest.id) };
}

function removeAllSubagents(state: OfficeState, project: string): OfficeState {
  return { ...state, agents: state.agents.filter((agent) => !(agent.role === 'subagent' && agent.project === project)) };
}

function finishMotion(coordinator: OfficeAgent): Motion {
  return coordinator.deployed ? 'celebrate' : 'stretch';
}

function blockedChange(event: WebEvent): Partial<OfficeAgent> {
  if (isRollback(event)) return { motion: 'facepalm', since: event.ts };
  if (event.payload['awaitingSelfDeploy'] !== undefined) return { motion: 'stretch', since: event.ts, deployed: true };
  return { motion: 'head-scratch', since: event.ts };
}

function endChange(coordinator: OfficeAgent, event: WebEvent): Partial<OfficeAgent> {
  const status = textOf(event.payload, 'status');
  const outcome = textOf(event.payload, 'outcome');
  const ended: Partial<OfficeAgent> = { active: false, endedAt: event.ts, outcome: outcome === '' ? status : outcome };
  if (status === AWAITING_DEPLOY_STATUS) return { ...ended, motion: 'stretch', since: event.ts };
  if (coordinator.motion === 'typing') return { ...ended, motion: 'idle', since: event.ts };
  return ended;
}

function endRun(state: OfficeState, event: WebEvent): OfficeState {
  const id = coordinatorId(event.project);
  const coordinator = findAgent(state, id);
  if (coordinator === undefined) return state;
  return removeAllSubagents(updateAgent(state, id, endChange(coordinator, event)), event.project);
}

/** An event for a coordinator that is already in its pod. */
function reduceWorkingEvent(state: OfficeState, coordinator: OfficeAgent, event: WebEvent): OfficeState {
  const id = coordinator.id;
  if (event.kind === 'subagent_start') return setMotion(addSubagent(state, event), id, 'typing', event);
  if (event.kind === 'subagent_stop') return removeSubagent(state, event.project);
  if (event.kind === 'deploy') return updateAgent(state, id, { motion: 'typing', since: event.ts, deployed: true });
  if (WORKING_KINDS.has(event.kind)) return setMotion(state, id, 'typing', event);
  if (event.kind === 'done') return setMotion(state, id, finishMotion(coordinator), event);
  if (event.kind === 'health' && event.payload['ok'] === true) return setMotion(state, id, 'celebrate', event);
  if (event.kind === 'stuck') return setMotion(state, id, 'head-scratch', event);
  if (event.kind === 'rollback') return setMotion(state, id, 'facepalm', event);
  if (event.kind === 'blocked') return updateAgent(state, id, blockedChange(event));
  if (event.kind === 'error' && isRollback(event)) return setMotion(state, id, 'facepalm', event);
  return state;
}

function reduceCoordinatorEvent(state: OfficeState, event: WebEvent): OfficeState {
  if (event.kind === 'dispatch' || event.kind === 'run_start') return startCoordinator(state, event);
  if (event.kind === 'run_end') return endRun(state, event);
  const withCoordinator = ensureCoordinator(state, event);
  const coordinator = findAgent(withCoordinator, coordinatorId(event.project));
  if (coordinator === undefined) return withCoordinator;
  return reduceWorkingEvent(withCoordinator, coordinator, event);
}

/** Kinds that place or move a coordinator; anything else with a project (a refusal, a hold) leaves the room alone. */
const COORDINATOR_KINDS: ReadonlySet<string> = new Set([
  'dispatch', 'run_start', 'run_end', 'subagent_start', 'subagent_stop', 'deploy', 'done', 'health', 'stuck', 'rollback', 'blocked', 'error',
  ...WORKING_KINDS,
]);

function isCoordinatorEvent(event: WebEvent): boolean {
  return event.project !== '' && event.ticket !== '' && COORDINATOR_KINDS.has(event.kind) && event.actor !== TRIAGE_ACTOR;
}

// ---- Leon, Tess and the office ----------------------------------------------------------------------

function reduceLeon(state: OfficeState, event: WebEvent): OfficeState {
  if (event.kind === 'dispatch') return updateAgent(state, LEON_ID, { motion: 'walk-to-pod', since: event.ts, target: event.project });
  if (event.kind === 'ask' && event.actor === LEON_ACTOR) return setMotion(state, LEON_ID, 'walk-to-phone', event);
  if (event.kind === 'answer') return setMotion(state, LEON_ID, 'idle', event);
  if (event.kind === 'message' && event.actor === LEON_ACTOR) return setMotion(state, LEON_ID, 'typing', event);
  return state;
}

function reduceTess(state: OfficeState, event: WebEvent): OfficeState {
  if (event.actor !== TRIAGE_ACTOR) return state;
  if (event.kind === 'triage_paused') return setMotion(state, TESS_ID, 'idle', event);
  if (TRIAGE_WORKING_KINDS.has(event.kind)) return setMotion(state, TESS_ID, 'typing', event);
  return state;
}

function reduceOffice(state: OfficeState, event: WebEvent): OfficeState {
  if (event.kind === 'usage_pause') return { ...state, paused: true };
  if (event.kind === 'usage_resume' || event.kind === 'dispatch') return { ...state, paused: false };
  if (event.kind !== 'heartbeat') return state;
  const ready = event.payload['ready'];
  return typeof ready === 'number' && Number.isFinite(ready) ? { ...state, queue: ready } : state;
}

/** One event applied to the office. Pure: the input state is never changed. */
export function reduce(state: OfficeState, event: WebEvent): OfficeState {
  let next = reduceOffice(state, event);
  next = reduceLeon(next, event);
  next = reduceTess(next, event);
  if (!isCoordinatorEvent(event)) return next;
  return reduceCoordinatorEvent(withProject(next, event.project), event);
}

/** Events applied in id order. */
export function reduceAll(state: OfficeState, events: readonly WebEvent[]): OfficeState {
  return [...events].sort((a, b) => a.id - b.id).reduce(reduce, state);
}

// ---- what the animator shows ------------------------------------------------------------------------

function ttlOf(agent: OfficeAgent): number | undefined {
  const atOwnDesk = agent.role === 'leon' || agent.role === 'tess';
  if (agent.motion === 'typing' && atOwnDesk) return DESK_TYPING_TTL_MS;
  return MOTION_TTL_MS[agent.motion];
}

function isExpired(agent: OfficeAgent, nowMs: number): boolean {
  const ttl = ttlOf(agent);
  if (ttl === undefined) return false;
  const sinceMs = Date.parse(agent.since);
  if (Number.isNaN(sinceMs)) return true;
  return nowMs - sinceMs > ttl;
}

/**
 * The motion to play now: coffee for everyone during a usage pause; transient motions fade to idle; an idle
 * agent with nothing Ready sleeps (a coordinator only once its run has ended).
 */
export function visibleMotion(agent: OfficeAgent, state: OfficeState, nowMs: number): Motion {
  if (state.paused) return 'coffee';
  const motion = isExpired(agent, nowMs) ? 'idle' : agent.motion;
  if (motion !== 'idle') return motion;
  const working = agent.role === 'coordinator' && agent.active;
  return state.queue === 0 && !working ? 'sleep' : 'idle';
}

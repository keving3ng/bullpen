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
  project: string;
  ticket: string;
  runId: string;
  motion: Motion;
  since: string;
  target: string;
  active: boolean;
  deployed: boolean;
  startedAt: string;
  endedAt: string;
  outcome: string;
}

export interface OfficeState {
  agents: readonly OfficeAgent[];
  projects: readonly string[];
  queue: number | undefined;
  paused: boolean;
  pausedUntilMs: number | undefined;
  nextSubagent: number;
}

export const LEON_ID = 'leon';
export const TESS_ID = 'tess';
const LEON_ACTOR = 'leon';
const TRIAGE_ACTOR = 'triage';
const AWAITING_DEPLOY_STATUS = 'awaiting_deploy';
const ROLLBACK_TEXT = /roll(ed|ing)?[\s-]?back/i;

const WORKING_KINDS: ReadonlySet<string> = new Set(['tool_use', 'test', 'commit', 'push', 'usage', 'subagent_start']);
const TRIAGE_WORKING_KINDS: ReadonlySet<string> = new Set(['triage', 'triage_run', 'triage_skipped', 'triage_answer']);

const MINUTE_MS = 60_000;
const MOTION_TTL_MS: Readonly<Partial<Record<Motion, number>>> = {
  'walk-to-pod': 1 * MINUTE_MS,
  celebrate: 10 * MINUTE_MS,
  stretch: 10 * MINUTE_MS,
  facepalm: 10 * MINUTE_MS,
};
const DESK_TYPING_TTL_MS = 5 * MINUTE_MS;

function fixedAgent(id: string, role: AgentRole): OfficeAgent {
  return {
    id, role, project: '', ticket: '', runId: '', motion: 'idle', since: '', target: '',
    active: false, deployed: false, startedAt: '', endedAt: '', outcome: '',
  };
}

export function initialOfficeState(): OfficeState {
  return { agents: [fixedAgent(LEON_ID, 'leon'), fixedAgent(TESS_ID, 'tess')], projects: [], queue: undefined, paused: false, pausedUntilMs: undefined, nextSubagent: 1 };
}

export function coordinatorId(project: string, ticket: string): string {
  return `coord:${project}:${ticket}`;
}

export function coordinatorsOf(state: OfficeState, project: string): OfficeAgent[] {
  return state.agents.filter((agent) => agent.role === 'coordinator' && agent.project === project);
}

export function findAgent(state: OfficeState, id: string): OfficeAgent | undefined {
  return state.agents.find((agent) => agent.id === id);
}

export function subagentsOf(state: OfficeState, project: string, ticket?: string): OfficeAgent[] {
  return state.agents.filter((agent) => agent.role === 'subagent' && agent.project === project && (ticket === undefined || agent.ticket === ticket));
}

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

function isSubagentOf(agent: OfficeAgent, project: string, ticket: string): boolean {
  return agent.role === 'subagent' && agent.project === project && agent.ticket === ticket;
}

function startCoordinator(state: OfficeState, event: WebEvent): OfficeState {
  const id = coordinatorId(event.project, event.ticket);
  const runId = textOf(event.payload, 'runId');
  const existing = findAgent(state, id);
  if (existing !== undefined && existing.active) return updateAgent(state, id, { runId: runId === '' ? existing.runId : runId });
  const coordinator: OfficeAgent = {
    ...fixedAgent(id, 'coordinator'),
    project: event.project, ticket: event.ticket, runId, since: event.ts, active: true, startedAt: event.ts,
  };
  const endedHere = (agent: OfficeAgent): boolean => agent.role === 'coordinator' && agent.project === event.project && !agent.active;
  const others = state.agents.filter((agent) => agent.id !== id && !endedHere(agent) && !isSubagentOf(agent, event.project, event.ticket));
  return { ...state, agents: [...others, coordinator] };
}

function addSubagent(state: OfficeState, event: WebEvent): OfficeState {
  const subagent: OfficeAgent = {
    ...fixedAgent(`sub:${event.project}:${state.nextSubagent}`, 'subagent'),
    project: event.project, ticket: event.ticket, motion: 'typing', since: event.ts, active: true, startedAt: event.ts,
  };
  return { ...state, agents: [...state.agents, subagent], nextSubagent: state.nextSubagent + 1 };
}

function removeSubagent(state: OfficeState, event: WebEvent): OfficeState {
  const newest = subagentsOf(state, event.project, event.ticket).at(-1);
  if (newest === undefined) return state;
  return { ...state, agents: state.agents.filter((agent) => agent.id !== newest.id) };
}

function removeRunSubagents(state: OfficeState, event: WebEvent): OfficeState {
  return { ...state, agents: state.agents.filter((agent) => !isSubagentOf(agent, event.project, event.ticket)) };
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

function isOtherRun(coordinator: OfficeAgent, event: WebEvent): boolean {
  const runId = textOf(event.payload, 'runId');
  return runId !== '' && coordinator.runId !== '' && runId !== coordinator.runId;
}

const SEATING_KINDS: ReadonlySet<string> = new Set([...WORKING_KINDS, 'deploy']);

function reduceSeatedEvent(state: OfficeState, coordinator: OfficeAgent, event: WebEvent): OfficeState {
  const id = coordinator.id;
  if (event.kind === 'run_end') return isOtherRun(coordinator, event) ? state : removeRunSubagents(updateAgent(state, id, endChange(coordinator, event)), event);
  if (event.kind === 'subagent_stop') return removeSubagent(state, event);
  if (SEATING_KINDS.has(event.kind) && !coordinator.active) return state;
  if (event.kind === 'subagent_start') return setMotion(addSubagent(state, event), id, 'typing', event);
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
  const seated = findAgent(state, coordinatorId(event.project, event.ticket));
  if (seated !== undefined) return reduceSeatedEvent(state, seated, event);
  if (!SEATING_KINDS.has(event.kind)) return state;
  const started = startCoordinator(state, event);
  const coordinator = findAgent(started, coordinatorId(event.project, event.ticket));
  return coordinator === undefined ? started : reduceSeatedEvent(started, coordinator, event);
}

const COORDINATOR_KINDS: ReadonlySet<string> = new Set([
  'dispatch', 'run_start', 'run_end', 'subagent_start', 'subagent_stop', 'deploy', 'done', 'health', 'stuck', 'rollback', 'blocked', 'error',
  ...WORKING_KINDS,
]);

function isCoordinatorEvent(event: WebEvent): boolean {
  return event.project !== '' && event.ticket !== '' && COORDINATOR_KINDS.has(event.kind) && event.actor !== TRIAGE_ACTOR;
}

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

const MS_PER_SECOND = 1_000;

function pauseEndMs(payload: WebEvent['payload']): number | undefined {
  const seconds = payload['pausedUntil'] ?? payload['resetsAt'];
  return typeof seconds === 'number' && Number.isFinite(seconds) ? seconds * MS_PER_SECOND : undefined;
}

function reduceOffice(state: OfficeState, event: WebEvent): OfficeState {
  if (event.kind === 'usage_pause') return { ...state, paused: true, pausedUntilMs: pauseEndMs(event.payload) };
  if (event.kind === 'usage_resume' || event.kind === 'dispatch') return { ...state, paused: false, pausedUntilMs: undefined };
  if (event.kind !== 'heartbeat') return state;
  const ready = event.payload['ready'];
  return typeof ready === 'number' && Number.isFinite(ready) ? { ...state, queue: ready } : state;
}

export function reduce(state: OfficeState, event: WebEvent): OfficeState {
  let next = reduceOffice(state, event);
  next = reduceLeon(next, event);
  next = reduceTess(next, event);
  if (!isCoordinatorEvent(event)) return next;
  return reduceCoordinatorEvent(withProject(next, event.project), event);
}

export function reduceAll(state: OfficeState, events: readonly WebEvent[]): OfficeState {
  return [...events].sort((a, b) => a.id - b.id).reduce(reduce, state);
}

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

export function isPaused(state: OfficeState, nowMs: number): boolean {
  if (!state.paused) return false;
  return state.pausedUntilMs === undefined || nowMs < state.pausedUntilMs;
}

export function visibleMotion(agent: OfficeAgent, state: OfficeState, nowMs: number): Motion {
  if (isPaused(state, nowMs)) return 'coffee';
  const motion = isExpired(agent, nowMs) ? 'idle' : agent.motion;
  if (motion !== 'idle') return motion;
  const working = agent.role === 'coordinator' && agent.active;
  return state.queue === 0 && !working ? 'sleep' : 'idle';
}

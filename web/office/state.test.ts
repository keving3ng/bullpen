import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WebEvent } from '../events.js';
import type { JsonRecord } from '../read.js';
import { toCoordinatorRun } from './detail-run.js';
import { projectColor, projectColors, PROJECT_PALETTE } from './palette.js';
import {
  coordinatorId, findAgent, initialOfficeState, LEON_ID, reduce, reduceAll, subagentsOf, TESS_ID, visibleMotion,
} from './state.js';
import type { Motion, OfficeState } from './state.js';

const T0 = Date.parse('2026-12-03T10:00:00.000Z');
const SECOND_MS = 1_000;
const HOUR_MS = 3_600_000;

let nextId = 1;

interface EventSpec {
  kind: string;
  actor?: string;
  project?: string;
  ticket?: string;
  payload?: JsonRecord;
  atMs?: number;
}

function ev(spec: EventSpec): WebEvent {
  const id = nextId;
  nextId += 1;
  return {
    id,
    ts: new Date(spec.atMs ?? T0).toISOString(),
    actor: spec.actor ?? 'bullpen',
    kind: spec.kind,
    project: spec.project ?? '',
    ticket: spec.ticket ?? '',
    payload: spec.payload ?? {},
  };
}

/** What a coordinator for `project` logs: the run's events carry project and ticket (supervisor runEvent). */
function run(kind: string, project = 'overpour', payload: JsonRecord = {}, actor = 'bullpen'): WebEvent {
  return ev({ kind, actor, project, ticket: `${project.toUpperCase()}-1`, payload });
}

function coord(kind: string, project = 'overpour', payload: JsonRecord = {}): WebEvent {
  return run(kind, project, payload, `bullpen-coord-${project}-${project.toUpperCase()}-1`);
}

function dispatched(project = 'overpour'): WebEvent[] {
  return [run('dispatch', project, { runId: `run-${project}`, priority: 2, auto: true, overflow: false }), run('run_start', project, { runId: `run-${project}` })];
}

function heartbeat(ready: number): WebEvent {
  return ev({ kind: 'heartbeat', actor: 'heartbeat', payload: { reason: 'heartbeat', ready, stuck: 0 } });
}

function motionOf(state: OfficeState, id: string, nowMs = T0 + SECOND_MS): Motion {
  const agent = findAgent(state, id);
  assert.ok(agent !== undefined, `no agent ${id}`);
  return visibleMotion(agent, state, nowMs);
}

const COORD = coordinatorId('overpour');

test('office: dispatch walks Leon to the pod and seats a coordinator there', () => {
  const state = reduceAll(initialOfficeState(), dispatched());
  const leon = findAgent(state, LEON_ID);
  assert.equal(leon?.motion, 'walk-to-pod');
  assert.equal(leon?.target, 'overpour');
  assert.equal(motionOf(state, LEON_ID), 'walk-to-pod');
  const coordinator = findAgent(state, COORD);
  assert.equal(coordinator?.active, true);
  assert.equal(coordinator?.ticket, 'OVERPOUR-1');
  assert.equal(coordinator?.runId, 'run-overpour');
  assert.equal(motionOf(state, COORD), 'idle');
  // The walk is transient: a minute later Leon is back to idle filler.
  assert.equal(motionOf(state, LEON_ID, T0 + 2 * 60 * SECOND_MS), 'idle');
});

test('office: a working coordinator or subagent types at the desk', () => {
  const state = reduceAll(initialOfficeState(), [...dispatched(), coord('tool_use', 'overpour', { name: 'Edit' })]);
  assert.equal(motionOf(state, COORD), 'typing');
  // Typing lasts while the run is active, however long ago the last tool call was.
  assert.equal(motionOf(state, COORD, T0 + HOUR_MS), 'typing');
});

test('office: deploy then done (health OK) makes the coordinator celebrate', () => {
  const state = reduceAll(initialOfficeState(), [
    ...dispatched(), coord('deploy', 'overpour', { command: 'keg deploy' }), run('done', 'overpour', { runId: 'run-overpour', summary: 's' }),
    run('run_end', 'overpour', { runId: 'run-overpour', status: 'done', outcome: 'done' }),
  ]);
  assert.equal(motionOf(state, COORD), 'celebrate');
  assert.equal(findAgent(state, COORD)?.active, false);
  // A literal health OK event (none is logged today) celebrates too.
  const healthy = reduceAll(initialOfficeState(), [...dispatched(), run('health', 'overpour', { ok: true })]);
  assert.equal(motionOf(healthy, COORD), 'celebrate');
});

test('office: idle with an empty queue sleeps; a Ready ticket wakes it', () => {
  const ended = reduceAll(initialOfficeState(), [
    ...dispatched(), coord('tool_use'), run('run_end', 'overpour', { runId: 'run-overpour', status: 'stopped', outcome: 'stopped' }),
  ]);
  const empty = reduce(ended, heartbeat(0));
  assert.equal(empty.queue, 0);
  assert.equal(motionOf(empty, COORD), 'sleep');
  assert.equal(motionOf(empty, LEON_ID, T0 + HOUR_MS), 'sleep');
  assert.equal(motionOf(empty, TESS_ID), 'sleep');
  const ready = reduce(empty, heartbeat(3));
  assert.equal(motionOf(ready, COORD), 'idle');
  // An active coordinator never sleeps, even with nothing Ready.
  const active = reduce(reduceAll(initialOfficeState(), dispatched()), heartbeat(0));
  assert.equal(motionOf(active, COORD), 'idle');
});

test('office: finished and waiting stretches (done without deploy, self-deploy park, awaiting_deploy)', () => {
  const done = reduceAll(initialOfficeState(), [...dispatched(), coord('tool_use'), run('done', 'overpour', { summary: 's' })]);
  assert.equal(motionOf(done, COORD), 'stretch');
  const parked = reduceAll(initialOfficeState(), [...dispatched(), run('blocked', 'overpour', { runId: 'r', reason: 'waiting for approval', awaitingSelfDeploy: 'sd-1' })]);
  assert.equal(motionOf(parked, COORD), 'stretch');
  // ...and once that self-deploy lands, its done is a deploy: celebrate.
  assert.equal(motionOf(reduce(parked, run('done', 'overpour', { summary: 's' })), COORD), 'celebrate');
  const awaiting = reduceAll(initialOfficeState(), [...dispatched(), run('run_end', 'overpour', { runId: 'r', status: 'awaiting_deploy', outcome: 'awaiting_deploy' })]);
  assert.equal(motionOf(awaiting, COORD), 'stretch');
});

test('office: stuck scratches its head (stuck kind or a plain blocked)', () => {
  const stuck = reduceAll(initialOfficeState(), [...dispatched(), coord('tool_use'), run('stuck', 'overpour')]);
  assert.equal(motionOf(stuck, COORD), 'head-scratch');
  const blocked = reduceAll(initialOfficeState(), [...dispatched(), run('blocked', 'overpour', { reason: 'tests fail on main' })]);
  assert.equal(motionOf(blocked, COORD), 'head-scratch');
  // It persists: a stuck ticket stays visibly stuck.
  assert.equal(motionOf(blocked, COORD, T0 + HOUR_MS), 'head-scratch');
});

test('office: a rollback is a facepalm (rollback kind, or blocked/error text saying so)', () => {
  const literal = reduceAll(initialOfficeState(), [...dispatched(), run('rollback', 'overpour')]);
  assert.equal(motionOf(literal, COORD), 'facepalm');
  const blocked = reduceAll(initialOfficeState(), [...dispatched(), run('blocked', 'overpour', { reason: 'health failed; Keg rolled back to the previous image' })]);
  assert.equal(motionOf(blocked, COORD), 'facepalm');
  const error = reduceAll(initialOfficeState(), [...dispatched(), run('error', 'overpour', { message: 'deploy rollback triggered' })]);
  assert.equal(motionOf(error, COORD), 'facepalm');
  const plainError = reduceAll(initialOfficeState(), [...dispatched(), coord('tool_use'), run('error', 'overpour', { message: 'lease lost' })]);
  assert.equal(motionOf(plainError, COORD), 'typing');
});

test('office: ask walks Leon to the phone until the answer', () => {
  const asked = reduce(initialOfficeState(), ev({ kind: 'ask', actor: 'leon', payload: { question: 'ship it?', options: ['yes', 'no'] } }));
  assert.equal(motionOf(asked, LEON_ID, T0 + HOUR_MS), 'walk-to-phone');
  const answered = reduce(asked, ev({ kind: 'answer', actor: 'kevin', payload: { askId: 1, answer: 'yes' } }));
  assert.equal(motionOf(answered, LEON_ID), 'idle');
});

test('office: usage_pause dims the office and sends everyone for coffee until usage_resume', () => {
  const working = reduceAll(initialOfficeState(), [...dispatched(), coord('tool_use')]);
  const paused = reduce(working, ev({ kind: 'usage_pause', payload: { pausedUntil: '2026-12-03T15:00:00Z', reason: 'window' } }));
  assert.equal(paused.paused, true);
  for (const agent of paused.agents) assert.equal(visibleMotion(agent, paused, T0), 'coffee');
  // A coordinator's own limit hit (finalize: usage_pause with project and ticket) pauses the office too.
  assert.equal(reduce(working, run('usage_pause', 'overpour', { resetsAt: null })).paused, true);
  const resumed = reduce(paused, ev({ kind: 'usage_resume', payload: { pausedUntil: '2026-12-03T15:00:00Z', reason: null } }));
  assert.equal(resumed.paused, false);
  assert.equal(motionOf(resumed, COORD), 'typing');
});

test('office: anything else is idle filler', () => {
  const state = reduceAll(initialOfficeState(), [
    ev({ kind: 'notice', payload: { kind: 'exception' } }), ev({ kind: 'job_run', actor: 'scheduler' }), run('refused', 'kwant'), run('hold', 'kwant'),
  ]);
  assert.equal(motionOf(state, LEON_ID), 'idle');
  assert.equal(motionOf(state, TESS_ID), 'idle');
  assert.deepEqual(state.projects, []);
  assert.equal(findAgent(state, coordinatorId('kwant')), undefined);
});

test('office: Leon types when he writes and Tess types while triaging; both fade after a while', () => {
  const state = reduceAll(initialOfficeState(), [
    ev({ kind: 'message', actor: 'leon', payload: { text: 'hi' } }), ev({ kind: 'triage_run', actor: 'triage', payload: {} }),
  ]);
  assert.equal(motionOf(state, LEON_ID), 'typing');
  assert.equal(motionOf(state, TESS_ID), 'typing');
  assert.equal(motionOf(state, LEON_ID, T0 + HOUR_MS), 'idle');
  // Kevin's messages move nobody.
  assert.equal(motionOf(reduce(initialOfficeState(), ev({ kind: 'message', actor: 'kevin', payload: { text: 'hi' } })), LEON_ID), 'idle');
});

test('office: subagents appear on subagent_start and leave on subagent_stop, newest first', () => {
  let state = reduceAll(initialOfficeState(), [...dispatched(), coord('subagent_start', 'overpour', { name: 'Task' }), coord('subagent_start', 'overpour', { name: 'Task' })]);
  const started = subagentsOf(state, 'overpour');
  assert.equal(started.length, 2);
  assert.ok(started.every((agent) => agent.motion === 'typing' && agent.ticket === 'OVERPOUR-1'));
  assert.equal(motionOf(state, COORD), 'typing');
  state = reduce(state, coord('subagent_stop'));
  assert.deepEqual(subagentsOf(state, 'overpour').map((agent) => agent.id), [started[0]?.id]);
  state = reduce(state, coord('subagent_stop'));
  assert.equal(subagentsOf(state, 'overpour').length, 0);
  // A stop with no subagent open changes nothing (and never goes negative).
  const extra = reduce(state, coord('subagent_stop'));
  assert.equal(subagentsOf(extra, 'overpour').length, 0);
  assert.equal(extra.agents.length, state.agents.length);
});

test('office: run_end sends the run\'s subagents away and a new dispatch replaces the coordinator', () => {
  let state = reduceAll(initialOfficeState(), [...dispatched(), coord('subagent_start', 'overpour', { name: 'Task' })]);
  state = reduce(state, run('run_end', 'overpour', { runId: 'run-overpour', status: 'blocked', outcome: 'blocked' }));
  assert.equal(subagentsOf(state, 'overpour').length, 0);
  assert.equal(findAgent(state, COORD)?.outcome, 'blocked');
  const next = reduce(state, ev({ kind: 'dispatch', project: 'overpour', ticket: 'OVERPOUR-2', payload: { runId: 'run-2' } }));
  const coordinator = findAgent(next, COORD);
  assert.equal(coordinator?.ticket, 'OVERPOUR-2');
  assert.equal(coordinator?.active, true);
  assert.equal(next.agents.filter((agent) => agent.role === 'coordinator').length, 1);
});

test('office: the whiteboard queue count follows the heartbeat', () => {
  let state = initialOfficeState();
  assert.equal(state.queue, undefined);
  state = reduce(state, heartbeat(4));
  assert.equal(state.queue, 4);
  state = reduce(state, ev({ kind: 'heartbeat', actor: 'heartbeat', payload: { ready: 'lots' } }));
  assert.equal(state.queue, 4);
  state = reduce(state, heartbeat(0));
  assert.equal(state.queue, 0);
});

test('office: pods keep the order projects were first seen, whatever comes later', () => {
  let state = reduceAll(initialOfficeState(), [...dispatched('kwant'), ...dispatched('overpour'), coord('tool_use', 'kwant'), ...dispatched('vball')]);
  assert.deepEqual(state.projects, ['kwant', 'overpour', 'vball']);
  // Ending runs, replacing coordinators and new events for old projects never reorder the pods.
  state = reduceAll(state, [run('run_end', 'kwant', { status: 'done' }), ...dispatched('kwant'), coord('tool_use', 'vball')]);
  assert.deepEqual(state.projects, ['kwant', 'overpour', 'vball']);
  // The office keeps its state as events stream in, so pods hold even after the event log forgets old events.
  assert.deepEqual(reduce(state, coord('tool_use', 'jem')).projects, ['kwant', 'overpour', 'vball', 'jem']);
});

test('office: reduce is pure and reduceAll applies events in id order', () => {
  const before = reduceAll(initialOfficeState(), dispatched());
  const snapshot = JSON.stringify(before);
  reduce(before, coord('subagent_start'));
  reduce(before, ev({ kind: 'usage_pause' }));
  assert.equal(JSON.stringify(before), snapshot);
  const [first, second] = dispatched('kwant');
  assert.ok(first !== undefined && second !== undefined);
  assert.deepEqual(reduceAll(initialOfficeState(), [second, first]), reduceAll(initialOfficeState(), [first, second]));
});

test('office: a clicked coordinator opens the detail for its ticket', () => {
  const state = reduceAll(initialOfficeState(), dispatched());
  const coordinator = findAgent(state, COORD);
  assert.ok(coordinator !== undefined);
  const detail = toCoordinatorRun(coordinator);
  assert.equal(detail.ticket, 'OVERPOUR-1');
  assert.equal(detail.project, 'overpour');
  assert.equal(detail.runId, 'run-overpour');
  assert.equal(detail.active, true);
  assert.equal(detail.status, 'running');
});

test('office: project colours are deterministic and from the palette', () => {
  assert.equal(projectColor('overpour'), projectColor('overpour'));
  assert.ok(PROJECT_PALETTE.includes(projectColor('kwant')));
  assert.ok(PROJECT_PALETTE.includes(projectColor('')));
});

test('office: pods get distinct colours while there are no more projects than colours', () => {
  const projects = ['vball-tracker', 'kwant', 'jem', 'matchamap', 'overpour', 'stuj', 'kgeng.dev', 'workbench'];
  const colors = projectColors(projects);
  assert.equal(new Set(colors.values()).size, projects.length);
  assert.equal(colors.get('kwant'), projectColors(projects).get('kwant'));
  // The first project always gets its own hash colour.
  assert.equal(colors.get('vball-tracker'), projectColor('vball-tracker'));
});

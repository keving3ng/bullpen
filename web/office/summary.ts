/**
 * The office as text, for a browser without WebGL: who is in the room and what each one is doing. Every value
 * goes on the page as text through escape.ts.
 */
import { el } from '../escape.js';
import type { Motion, OfficeAgent, OfficeState } from './state.js';
import { isPaused, visibleMotion } from './state.js';

export const NO_WEBGL_TEXT = 'The 3D office needs WebGL, which this browser does not offer. What it would show:';

const MOTION_TEXT: Readonly<Record<Motion, string>> = {
  idle: 'idle',
  'walk-to-pod': 'walking a ticket to a pod',
  typing: 'typing at the desk',
  celebrate: 'celebrating a deploy',
  stretch: 'finished, stretching',
  sleep: 'asleep at the desk',
  'head-scratch': 'stuck, scratching their head',
  facepalm: 'facepalming at a rollback',
  'walk-to-phone': 'at the phone, waiting on Kevin',
  coffee: 'at the coffee machine',
};

function agentName(agent: OfficeAgent): string {
  if (agent.role === 'leon') return 'Leon (chief of staff)';
  if (agent.role === 'tess') return 'Tess (triage)';
  if (agent.role === 'coordinator') return `${agent.project} coordinator, ${agent.ticket}`;
  return `${agent.project} subagent`;
}

/** One agent as text: who, then what they are doing now (the office tooltip and the fallback list). */
export function describeAgent(agent: OfficeAgent, state: OfficeState, nowMs: number): string {
  return `${agentName(agent)}: ${MOTION_TEXT[visibleMotion(agent, state, nowMs)]}`;
}

function queueText(state: OfficeState): string {
  if (state.queue === undefined) return 'Ready queue: not known yet.';
  return `Ready queue: ${state.queue}.`;
}

/** The summary block, freshly built: a lead line, the queue and the usage pause, then one line per agent. */
export function renderOfficeSummary(state: OfficeState, nowMs: number): HTMLElement {
  const lines = state.agents.map((agent) => el('li', { text: describeAgent(agent, state, nowMs) }));
  const facts = [queueText(state), isPaused(state, nowMs) ? 'Usage pause: the office is dimmed.' : ''].filter((text) => text !== '').join(' ');
  return el('div', { className: 'office-summary' }, [el('p', { text: NO_WEBGL_TEXT }), el('p', { text: facts }), el('ul', {}, lines)]);
}

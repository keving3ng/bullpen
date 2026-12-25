import { el } from '../escape.js';
import type { Motion, OfficeAgent, OfficeState } from './state.js';
import { isPaused, visibleMotion } from './state.js';

const MOTION_TEXT: Readonly<Record<Motion, string>> = {
  idle: 'idle',
  'walk-to-pod': 'handing out a ticket',
  typing: 'working',
  celebrate: 'finished, and it is live',
  stretch: 'finished',
  sleep: 'idle, no tickets are ready',
  'head-scratch': 'stuck',
  facepalm: 'a release was rolled back',
  'walk-to-phone': 'waiting on Kevin',
  coffee: 'paused',
};

function agentName(agent: OfficeAgent): string {
  if (agent.role === 'leon') return 'Leon (dispatch)';
  if (agent.role === 'tess') return 'Tess (triage)';
  if (agent.role === 'coordinator') return `${agent.project} coordinator, ${agent.ticket}`;
  return `${agent.project} subagent`;
}

export function describeAgent(agent: OfficeAgent, state: OfficeState, nowMs: number): string {
  return `${agentName(agent)}: ${MOTION_TEXT[visibleMotion(agent, state, nowMs)]}`;
}

function queueText(state: OfficeState): string {
  if (state.queue === undefined) return 'Ready queue: not known yet.';
  return `Ready queue: ${state.queue}.`;
}

export function renderOfficeSummary(state: OfficeState, nowMs: number): HTMLElement {
  const lines = state.agents.map((agent) => el('li', { text: describeAgent(agent, state, nowMs) }));
  const facts = [queueText(state), isPaused(state, nowMs) ? 'Paused to stay inside the usage limit.' : ''].filter((text) => text !== '').join(' ');
  return el('div', { className: 'office-summary' }, [el('p', { text: facts }), el('ul', { className: 'plain-list' }, lines)]);
}

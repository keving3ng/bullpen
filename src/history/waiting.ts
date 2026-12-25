import { APPROVAL_WAIT_MARKER } from '../coordinator/self-deploy-record.js';
import { isRecord } from '../errors.js';
import { statusSetBy } from './finish.js';
import type { TaskEvent } from './records.js';

const LEON_REVIEW_ACTION = 'Leon reviews';
const KEVIN_OWNERS = new Set(['user', 'shared']);
const CLAIM_KINDS = new Set(['claim', 'claim_resumed', 'claim_recovered', 'claim_transferred']);

interface WaitState {
  status: string | undefined;
  waitsOn: WaitsOn;
  since: number | undefined;
  total: number;
  released: boolean;
}

type WaitsOn = 'kevin' | 'other' | 'unrecorded';

function waitsOnOf(blocker: unknown): WaitsOn {
  if (!isRecord(blocker)) return 'unrecorded';
  const reason = blocker['reason'];
  if (typeof reason === 'string' && reason.includes(APPROVAL_WAIT_MARKER)) return 'kevin';
  const resolution = blocker['resolution'];
  if (!isRecord(resolution) || typeof resolution['owner'] !== 'string') return 'unrecorded';
  if (KEVIN_OWNERS.has(resolution['owner'])) return 'kevin';
  return resolution['action'] === LEON_REVIEW_ACTION ? 'unrecorded' : 'other';
}

function isBlockedOnKevin(status: string | undefined, waitsOn: WaitsOn): boolean {
  return status === 'blocked' && waitsOn === 'kevin';
}

function revealsGap(state: WaitState, event: TaskEvent, status: string | undefined): boolean {
  if (state.released && status !== undefined && status !== 'blocked') return true;
  return event.kind === 'updated' && status === undefined && 'blocker' in event.data && state.status !== 'blocked';
}

function leavesReviewUndecided(state: WaitState, event: TaskEvent): boolean {
  if (state.status !== 'review' || event.kind === 'review_decided') return false;
  if (CLAIM_KINDS.has(event.kind)) return true;
  const status = statusSetBy(event);
  return status !== undefined && status !== 'review';
}

function apply(state: WaitState, event: TaskEvent): WaitState | undefined {
  if (leavesReviewUndecided(state, event)) return undefined;
  if (CLAIM_KINDS.has(event.kind)) return transition(state, event, 'in_progress', state.waitsOn);
  if (event.kind === 'release') return { ...transition(state, event, 'ready', state.waitsOn), released: true };
  const status = statusSetBy(event);
  if (revealsGap(state, event, status)) return undefined;
  const waitsOn = 'blocker' in event.data ? waitsOnOf(event.data['blocker']) : state.waitsOn;
  if (status === undefined && !('blocker' in event.data)) return state;
  const next = status ?? state.status;
  if (next === 'blocked' && waitsOn === 'unrecorded') return undefined;
  return transition(state, event, next, waitsOn);
}

function transition(state: WaitState, event: TaskEvent, status: string | undefined, waitsOn: WaitsOn): WaitState {
  const waiting = status === 'review' || isBlockedOnKevin(status, waitsOn);
  const unchanged = status === state.status && waiting && state.since !== undefined;
  if (unchanged) return { ...state, waitsOn, released: false };
  const added = state.since === undefined ? 0 : event.at - state.since;
  return { status, waitsOn, since: waiting ? event.at : undefined, total: state.total + added, released: false };
}

export function secondsWaitingOnKevin(events: TaskEvent[], doneAt: number): number | undefined {
  let state: WaitState = { status: undefined, waitsOn: 'unrecorded', since: undefined, total: 0, released: false };
  for (const event of events) {
    if (event.at > doneAt) break;
    const next = apply(state, event);
    if (next === undefined) return undefined;
    state = next;
  }
  return state.total;
}

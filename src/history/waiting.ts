import { APPROVAL_WAIT_MARKER } from '../coordinator/self-deploy-record.js';
import { isRecord } from '../errors.js';
import { statusSetBy } from './finish.js';
import type { TaskEvent } from './records.js';

/**
 * The resolution action of a coordinator's block (finalize.ts). Leon may then pass it to Kevin without changing the
 * ticket, so whether it waited on him is not recorded.
 */
const LEON_REVIEW_ACTION = 'Leon reviews';
/** Blocker owners that mean Kevin has to act. */
const KEVIN_OWNERS = new Set(['user', 'shared']);
const CLAIM_KINDS = new Set(['claim', 'claim_resumed', 'claim_recovered', 'claim_transferred']);

interface WaitState {
  status: string | undefined;
  /** Whom the blocker waits on; Workbench keeps a blocker until an update replaces or clears it. */
  waitsOn: WaitsOn;
  /** Since when the ticket has been blocked on Kevin or in review. */
  since: number | undefined;
  /** Seconds waited on Kevin so far. */
  total: number;
  /** A release can block a ticket without logging it: set until the next event shows which it was. */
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

/** True when the record cannot say whether the ticket was waiting on Kevin before this event. */
function revealsGap(state: WaitState, event: TaskEvent, status: string | undefined): boolean {
  // After a release, only a claim (it was Ready) or a fresh block (it was not blocked) settles it.
  if (state.released && status !== undefined && status !== 'blocked') return true;
  // A blocker changed on a ticket the log never showed as blocked.
  return event.kind === 'updated' && status === undefined && 'blocker' in event.data && state.status !== 'blocked';
}

/** A review that ends without a recorded decision does not say whether Kevin was the one waited on. */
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

/**
 * Seconds a ticket waited on Kevin up to `doneAt`: blocked on his keg-stamper tap or with him as the blocker's owner,
 * or in a review he then decided. Undefined when the log cannot say.
 */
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

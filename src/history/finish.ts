import type { TaskEvent } from './records.js';

const STATUS_KINDS = new Set(['created', 'updated']);
const REVIEW_DECIDED = 'review_decided';

/** The status an event moved the ticket to, when the event says. */
export function statusSetBy(event: TaskEvent): string | undefined {
  const value = event.kind === REVIEW_DECIDED ? event.data['to'] : STATUS_KINDS.has(event.kind) ? event.data['status'] : undefined;
  return typeof value === 'string' ? value : undefined;
}

export interface Finish {
  /** When the change shipped. A hand-in that was later approved ships at the hand-in. Epoch seconds. */
  shippedAt: number;
  /** When the ticket last moved to done. Epoch seconds. */
  doneAt: number;
}

/**
 * The final move to done, from the event log, never from `updated_at`. Undefined when the log has none, or when the
 * ticket was created already done: that date is when it was written down.
 */
export function finishOf(events: TaskEvent[]): Finish | undefined {
  let done: { event: TaskEvent; handedIn: TaskEvent | undefined } | undefined;
  let handedIn: TaskEvent | undefined;
  for (const event of events) {
    const status = statusSetBy(event);
    if (status === undefined) continue;
    if (status === 'review') handedIn = event;
    else if (status === 'done') done ??= { event, handedIn };
    else {
      done = undefined;
      handedIn = undefined;
    }
  }
  if (done === undefined || done.event.kind === 'created') return undefined;
  const approved = done.handedIn !== undefined && done.event.kind === REVIEW_DECIDED;
  return { shippedAt: approved && done.handedIn !== undefined ? done.handedIn.at : done.event.at, doneAt: done.event.at };
}
